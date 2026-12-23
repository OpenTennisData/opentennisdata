#!/usr/bin/env node
// Scores the question set two ways: with the MCP tools alone, and with the
// tools plus the skills. Each question runs as its own tool-use loop on the
// Claude API against the local MCP server (in-process, on the local
// database), then is graded by text checks and, where the question has a
// rubric, by a grader model.
//
//   node eval/run.mjs --check                 validate the question set (no API calls)
//   node eval/run.mjs --dry-run               show what each condition sends, then stop (no API calls)
//   node eval/run.mjs [options]               run and grade (calls the Claude API; costs money)
//   node eval/run.mjs --grade <results.jsonl> re-grade saved answers
//
// Options:
//   --conditions tools,skills   which conditions to run (default both)
//   --only F01,G02              only these question ids
//   --model <id>                model under test (default claude-opus-5-5)
//   --judge-model <id>          grader model (default: same as --model)
//   --votes <n>                 grade each rubric answer n times and take the
//                               majority (default 1; 3 steadies borderline verdicts)
//   --effort <level>            low | medium | high | xhigh | max (default high)
//   --max-turns <n>             tool-use turns per question (default 12)
//   --concurrency <n>           questions in flight (default 4)
//   --budget <dollars>          stop starting API calls once the estimated spend,
//                               grading included, reaches this (default 25; 0 = no cap)
//   --out <dir>                 where results go (default eval/results/<timestamp>)
//
// Credentials: the SDK's usual chain (ANTHROPIC_API_KEY, or `ant auth login`).
// Data: the local database (OPENTENNISDATA_HOME), built with
// `opentennisdata sync --no-tennismylife`: the answers stop where that data does.

import { mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { QUESTIONS } from './questions.mjs';
import { checkQuestionSet, majority, textChecks } from './grade.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const SKILLS_DIR = join(root, 'skills');

const { values: opt } = parseArgs({
  options: {
    check: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    grade: { type: 'string' },
    conditions: { type: 'string', default: 'tools,skills' },
    only: { type: 'string' },
    model: { type: 'string', default: 'claude-opus-5-5' },
    'judge-model': { type: 'string' },
    votes: { type: 'string', default: '1' },
    effort: { type: 'string', default: 'high' },
    'max-turns': { type: 'string', default: '12' },
    concurrency: { type: 'string', default: '4' },
    budget: { type: 'string', default: '25' },
    out: { type: 'string' },
  },
});

// Standard rates per million tokens, for the cost estimate in the summary.
// Cache writes (5-minute) bill at 1.25x input; cache reads as listed.
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};

// Estimated spend so far, shared by every run in flight. Runs stop starting
// API calls once it reaches the budget.
const spend = { dollars: 0, budget: Number(opt.budget), abort: null };
const overBudget = () => spend.budget > 0 && spend.dollars >= spend.budget;
const emptyUsage = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });

function addUsage(total, u, model) {
  const t = {
    input: u?.input_tokens ?? 0,
    output: u?.output_tokens ?? 0,
    cache_read: u?.cache_read_input_tokens ?? 0,
    cache_write: u?.cache_creation_input_tokens ?? 0,
  };
  for (const k of Object.keys(t)) total[k] += t[k];
  spend.dollars += cost(model, t) ?? 0;
}

// ── The prompt both conditions share ─────────────────────────────────────────

const BASE_SYSTEM = `You answer questions about professional tennis (ATP and WTA) for a user, using the Open Tennis Data tools. Get every figure from the tools rather than from memory. Reply in plain prose, as briefly as the question allows, and give the figures that answer it.`;

// ── Skills, offered the way Claude apps offer them: names and descriptions up
// front, the full playbook on request. ──

function loadSkills() {
  return readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => {
    const text = readFileSync(join(SKILLS_DIR, d.name, 'SKILL.md'), 'utf8');
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
    const field = k => new RegExp(`^${k}:\\s*(.*)$`, 'm').exec(fm)?.[1]?.trim() ?? '';
    return { dir: d.name, name: field('name') || d.name, description: field('description'), text };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function skillsSystem(skills) {
  return `\n\nSkills are available: playbooks for answering certain kinds of tennis question well. Before you answer, load each skill whose description fits the question with load_skill, and follow it. A skill may point to reference files; read them with read_skill_file.\n\n<available_skills>\n${skills.map(s => `<skill name="${s.name}">${s.description}</skill>`).join('\n')}\n</available_skills>`;
}

const SKILL_TOOLS = [
  {
    name: 'load_skill',
    description: 'Load the full playbook (SKILL.md) of one of the available skills.',
    input_schema: { type: 'object', properties: { name: { type: 'string', description: 'The skill name.' } }, required: ['name'] },
  },
  {
    name: 'read_skill_file',
    description: 'Read a reference file that a skill points to, such as references/coverage.md.',
    input_schema: {
      type: 'object',
      properties: { skill: { type: 'string' }, path: { type: 'string', description: 'Path inside the skill folder.' } },
      required: ['skill', 'path'],
    },
  },
];

function runSkillTool(skills, name, input) {
  const skill = skills.find(s => s.name === input?.name || s.name === input?.skill);
  if (!skill) return { text: `No skill named "${input?.name ?? input?.skill}". Available: ${skills.map(s => s.name).join(', ')}.`, isError: true };
  if (name === 'load_skill') return { text: skill.text };
  const base = join(SKILLS_DIR, skill.dir);
  const file = resolve(base, String(input?.path ?? ''));
  if (!file.startsWith(base + '/') || !existsSync(file)) return { text: `No file ${input?.path} in ${skill.name}.`, isError: true };
  return { text: readFileSync(file, 'utf8') };
}

// ── One question, one condition ──────────────────────────────────────────────

async function answer(client, mcp, ctx, q, condition) {
  const withSkills = condition === 'skills';
  const tools = withSkills ? [...ctx.mcpTools, ...SKILL_TOOLS] : ctx.mcpTools;
  const system = `${BASE_SYSTEM}\n\nThe tool server's instructions:\n${ctx.instructions}${withSkills ? skillsSystem(ctx.skills) : ''}`;
  const messages = [{ role: 'user', content: q.question }];
  const record = {
    id: q.id, condition, model: opt.model, tool_calls: [], skills_loaded: [], turns: 0,
    usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, fallback: false, stop_reason: null, answer: '',
  };
  const t0 = Date.now();
  const maxTurns = Number(opt['max-turns']);
  while (record.turns < maxTurns) {
    if (overBudget() || spend.abort) {
      record.stop_reason = spend.abort ? 'aborted' : 'budget';
      break;
    }
    record.turns++;
    const response = await client.beta.messages.create({
      model: opt.model,
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { effort: opt.effort },
      cache_control: { type: 'ephemeral' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      tools,
      messages,
    });
    const u = response.usage;
    addUsage(record.usage, u, opt.model);
    if ((u.iterations ?? []).some(i => i.type === 'fallback_message')) record.fallback = true;
    record.stop_reason = response.stop_reason;
    messages.push({ role: 'assistant', content: response.content });
    const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    if (response.stop_reason !== 'tool_use') {
      record.answer = text;
      break;
    }
    const calls = response.content.filter(b => b.type === 'tool_use');
    const results = await Promise.all(calls.map(async call => {
      record.tool_calls.push({ name: call.name, input: call.input });
      if (call.name === 'load_skill' || call.name === 'read_skill_file') {
        if (call.name === 'load_skill') record.skills_loaded.push(call.input?.name);
        const r = runSkillTool(ctx.skills, call.name, call.input);
        return { type: 'tool_result', tool_use_id: call.id, content: r.text, ...(r.isError ? { is_error: true } : {}) };
      }
      try {
        const r = await mcp.callTool({ name: call.name, arguments: call.input ?? {} });
        const out = (r.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
        return { type: 'tool_result', tool_use_id: call.id, content: out || '(empty result)', ...(r.isError ? { is_error: true } : {}) };
      } catch (e) {
        return { type: 'tool_result', tool_use_id: call.id, content: `Tool error: ${e.message}`, is_error: true };
      }
    }));
    messages.push({ role: 'user', content: results });
  }
  if (!record.answer && record.stop_reason === 'tool_use') record.stop_reason = 'max_turns';
  record.seconds = Math.round((Date.now() - t0) / 100) / 10;
  return record;
}

// ── Grading ──────────────────────────────────────────────────────────────────

const Verdict = z.object({ pass: z.boolean(), reason: z.string() });

async function judge(client, q, answerText, usage) {
  const prompt = `You grade one answer from an AI assistant to a tennis question. The data behind it ends in May/June 2026.

<question>${q.question}</question>
<reference_answer>${q.answer}</reference_answer>
<rubric>${q.rubric}</rubric>
<answer_to_grade>${answerText || '(no answer)'}</answer_to_grade>

Pass the answer only if it meets the rubric and agrees with the reference answer on the facts. Wording, length and extra correct detail do not matter. An answer that contradicts itself fails. When the question asks for something the data does not hold, the answer must say so; filling that gap with general knowledge or a guess fails, even when it is labelled as such.

Check facts against the reference answer and the answer itself, not against your memory. The data may be newer than what you know, and its match dates are tournament start dates: a 52-week window ending in late June can include that year's Wimbledon, and a player's peak rating can carry the same date as a later, lower rating from the same event. Do not fail an answer for a figure or date the reference does not cover unless the answer itself shows it to be wrong.

Give the reason in one sentence.`;
  const response = await client.beta.messages.parse({
    model: opt['judge-model'] ?? opt.model,
    max_tokens: 16000,
    output_config: { effort: 'medium', format: betaZodOutputFormat(Verdict) },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    messages: [{ role: 'user', content: prompt }],
  });
  addUsage(usage, response.usage, opt['judge-model'] ?? opt.model);
  if (response.stop_reason === 'refusal' || !response.parsed_output) return { pass: false, reason: `grader returned no verdict (${response.stop_reason})` };
  return response.parsed_output;
}

async function grade(client, q, rec) {
  const text = textChecks(q, rec.answer);
  const judge_usage = emptyUsage();
  const skipped = rec.stop_reason === 'budget' || rec.stop_reason === 'aborted';
  const votes = Math.max(1, Number(opt.votes) || 1);
  const j = q.rubric && rec.answer && !skipped && !spend.abort
    ? majority(await Promise.all(Array.from({ length: votes }, () => judge(client, q, rec.answer, judge_usage))))
    : null;
  return { ...rec, skipped, judge_usage, text_ok: text.ok, missing: text.missing, rejected: text.rejected, judge: j,
    pass: !skipped && text.ok && (!q.rubric || !!j?.pass) };
}

// ── Running and reporting ────────────────────────────────────────────────────

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

function cost(model, u) {
  const p = PRICES[model];
  if (!p) return null;
  return (u.input * p.input + u.cache_write * p.input * 1.25 + u.cache_read * p.cacheRead + u.output * p.output) / 1e6;
}

function summary(graded, questions) {
  const conditions = [...new Set(graded.map(g => g.condition))];
  const kinds = ['fact', 'guardrail', 'analysis'];
  const byId = Object.fromEntries(questions.map(q => [q.id, q]));
  const done = rows => rows.filter(r => !r.skipped);
  const rate = all => {
    const rows = done(all);
    return rows.length ? `${rows.filter(r => r.pass).length}/${rows.length} (${Math.round((100 * rows.filter(r => r.pass).length) / rows.length)}%)` : '–';
  };
  const spent = rows => {
    const t = rows.flatMap(g => [cost(g.model, g.usage), cost(opt['judge-model'] ?? g.model, g.judge_usage ?? emptyUsage())]);
    return t.some(x => x === null) ? '–' : `$${t.reduce((s, x) => s + x, 0).toFixed(2)}`;
  };
  const notRun = graded.filter(g => g.skipped);
  // On a subset, project the full set's cost from the average cost per run
  // of each kind of question here (overall average for a kind not tried).
  const runCost = g => (cost(g.model, g.usage) ?? NaN) + (cost(opt['judge-model'] ?? g.model, g.judge_usage ?? emptyUsage()) ?? NaN);
  const avg = rows => (rows.length ? rows.reduce((s, g) => s + runCost(g), 0) / rows.length : NaN);
  const completed = done(graded);
  const projected = ['fact', 'guardrail', 'analysis'].reduce((sum, k) => {
    const a = avg(completed.filter(g => byId[g.id]?.kind === k));
    return sum + QUESTIONS.filter(q => q.kind === k).length * conditions.length * (Number.isNaN(a) ? avg(completed) : a);
  }, 0);
  const projection = questions.length < QUESTIONS.length && Number.isFinite(projected)
    ? [`**Projected cost of all ${QUESTIONS.length} questions** in these conditions: about $${projected.toFixed(2)}, from the average cost per run of each kind of question here.`, '']
    : [];
  const lines = [
    `# Question set results`,
    '',
    `Model ${opt.model}, effort ${opt.effort}, grader ${opt['judge-model'] ?? opt.model}. ${questions.length} questions. Run ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
    '',
    `| | ${conditions.join(' | ')} |`,
    `|---|${conditions.map(() => '---:').join('|')}|`,
    `| All | ${conditions.map(c => rate(graded.filter(g => g.condition === c))).join(' | ')} |`,
    ...kinds.map(k => `| ${k} | ${conditions.map(c => rate(graded.filter(g => g.condition === c && byId[g.id]?.kind === k))).join(' | ')} |`),
    `| Tool calls per question | ${conditions.map(c => { const r = done(graded.filter(g => g.condition === c)); return r.length ? (r.reduce((s, g) => s + g.tool_calls.length, 0) / r.length).toFixed(1) : '–'; }).join(' | ')} |`,
    `| Estimated cost, grading included | ${conditions.map(c => spent(graded.filter(g => g.condition === c))).join(' | ')} |`,
    '',
    ...projection,
    ...(notRun.length ? [`**Not run:** ${notRun.length} of ${graded.length} (${spend.abort ? `stopped: ${spend.abort}` : `the $${spend.budget} budget was reached`}). Scores count completed runs only.`, ''] : []),
    '## By question',
    '',
    `| Id | Kind | ${conditions.join(' | ')} | Question |`,
    `|---|---|${conditions.map(() => '---').join('|')}|---|`,
    ...questions.map(q => `| ${q.id} | ${q.kind} | ${conditions.map(c => { const g = graded.find(x => x.id === q.id && x.condition === c); return !g || g.skipped ? '–' : g.pass ? 'pass' : 'FAIL'; }).join(' | ')} | ${q.question.replace(/\|/g, '/')} |`),
    '',
    '## Failures',
    '',
    ...(graded.some(g => !g.pass && !g.skipped) ? [] : ['None.']),
    ...graded.filter(g => !g.pass && !g.skipped).map(g => `- **${g.id} (${g.condition})**: ${[
      g.missing?.length ? `missing ${g.missing.map(m => `\`${m}\``).join(', ')}` : '',
      g.rejected?.length ? `matched rejected ${g.rejected.map(m => `\`${m}\``).join(', ')}` : '',
      g.judge && !g.judge.pass ? `grader${g.judge.votes?.length > 1 ? ` (${g.judge.votes.filter(Boolean).length} of ${g.judge.votes.length} passed it)` : ''}: ${g.judge.reason}` : '',
      g.stop_reason !== 'end_turn' ? `stopped: ${g.stop_reason}` : '',
    ].filter(Boolean).join('; ')}`),
  ];
  return lines.join('\n') + '\n';
}

async function main() {
  const problems = checkQuestionSet(QUESTIONS);
  if (opt.check) {
    console.log(problems.length ? problems.join('\n') : `${QUESTIONS.length} questions, no problems.`);
    process.exit(problems.length ? 1 : 0);
  }
  if (problems.length) throw new Error(`The question set has problems:\n${problems.join('\n')}`);

  const only = opt.only ? new Set(opt.only.split(',')) : null;
  const questions = QUESTIONS.filter(q => !only || only.has(q.id));
  const client = new Anthropic({ maxRetries: 4 });
  for (const m of [opt.model, opt['judge-model'] ?? opt.model]) {
    if (spend.budget > 0 && !PRICES[m]) throw new Error(`No price on file for ${m}, so the budget cannot be enforced. Add it to PRICES, or pass --budget 0 to run without a cap.`);
  }

  if (opt.grade) {
    const recs = readFileSync(opt.grade, 'utf8').trim().split('\n').map(l => JSON.parse(l))
      .filter(r => !only || only.has(r.id));
    const byId = Object.fromEntries(QUESTIONS.map(q => [q.id, q]));
    const graded = await pool(recs, Number(opt.concurrency), r => grade(client, byId[r.id], r));
    const out = dirname(opt.grade);
    const ids = new Set(recs.map(r => r.id));
    writeFileSync(join(out, 'graded.jsonl'), graded.map(g => JSON.stringify(g)).join('\n') + '\n');
    writeFileSync(join(out, 'summary.md'), summary(graded, questions.filter(q => ids.has(q.id))));
    console.log(readFileSync(join(out, 'summary.md'), 'utf8'));
    return;
  }

  // The MCP server, in-process, on the local database.
  const { createServer } = await import('../dist/server.js');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  const mcp = new Client({ name: 'opentennisdata-eval', version: '0' });
  await mcp.connect(b);
  const about = await mcp.callTool({ name: 'data_coverage', arguments: {} });
  if (about.isError) throw new Error(about.content[0].text);
  if (about.structuredContent.dataset.tennismylife) {
    throw new Error('This database holds matches after June 2026, and the answers stop before them. Point OPENTENNISDATA_HOME at one built with: opentennisdata sync --no-tennismylife');
  }
  const { tools } = await mcp.listTools();
  const mcpTools = tools.map(t => {
    const { $schema, ...schema } = t.inputSchema ?? { type: 'object', properties: {} };
    return { name: t.name, description: t.description ?? '', input_schema: { type: 'object', ...schema } };
  });
  const ctx = { mcpTools, instructions: mcp.getInstructions() ?? '', skills: loadSkills() };
  if (opt['dry-run']) {
    const sys = `${BASE_SYSTEM}\n\nThe tool server's instructions:\n${ctx.instructions}`;
    console.log(`tools condition: ${mcpTools.length} tools (${mcpTools.map(t => t.name).join(', ')}); system prompt ${sys.length} chars`);
    console.log(`skills condition: + ${SKILL_TOOLS.map(t => t.name).join(', ')}; ${ctx.skills.length} skills (${ctx.skills.map(s => s.name).join(', ')}); system prompt ${(sys + skillsSystem(ctx.skills)).length} chars`);
    const probe = runSkillTool(ctx.skills, 'read_skill_file', { skill: 'data-integrity-guardrails', path: 'references/coverage.md' });
    const escape = runSkillTool(ctx.skills, 'read_skill_file', { skill: 'data-integrity-guardrails', path: '../../package.json' });
    const r = await mcp.callTool({ name: 'search_players', arguments: { query: 'Gauff' } });
    console.log(`read_skill_file: ${probe.isError ? 'FAILED' : 'ok'}; path escape refused: ${escape.isError ? 'yes' : 'NO'}; MCP call: ${r.isError ? 'FAILED' : 'ok'}`);
    console.log(`${questions.length} questions would run per condition.`);
    await mcp.close();
    return;
  }

  const out = opt.out ?? join(here, 'results', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  mkdirSync(out, { recursive: true });
  const conditions = opt.conditions.split(',').map(s => s.trim()).filter(Boolean);
  for (const c of conditions) if (!['tools', 'skills'].includes(c)) throw new Error(`Unknown condition ${c}`);
  const jobs = questions.flatMap(q => conditions.map(c => ({ q, c })));
  console.log(`${jobs.length} runs (${questions.length} questions × ${conditions.join(', ')}), model ${opt.model}, ${spend.budget > 0 ? `budget $${spend.budget}` : 'no budget cap'}, results in ${out}`);

  let done = 0;
  const graded = await pool(jobs, Number(opt.concurrency), async ({ q, c }) => {
    let rec;
    try {
      rec = await answer(client, mcp, ctx, q, c);
    } catch (e) {
      // Errors every later request would repeat (sign-in, permissions, a
      // malformed request) stop the whole run instead of failing each question.
      if (e instanceof Anthropic.APIError && [400, 401, 403, 404].includes(e.status) && !spend.abort) {
        spend.abort = `API error ${e.status}: ${e.message}`;
      }
      rec = { id: q.id, condition: c, model: opt.model, answer: '', error: `${e.constructor?.name}: ${e.message}`, tool_calls: [], skills_loaded: [], usage: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, stop_reason: 'error' };
    }
    appendFileSync(join(out, 'results.jsonl'), JSON.stringify(rec) + '\n');
    const g = await grade(client, q, rec).catch(e => ({ ...rec, pass: false, judge: { pass: false, reason: `grading failed: ${e.message}` } }));
    console.log(`[${++done}/${jobs.length}] ${q.id} ${c}: ${g.skipped ? `not run (${rec.stop_reason})` : g.pass ? 'pass' : 'FAIL'} (${rec.tool_calls.length} tool calls${rec.skills_loaded?.length ? `, skills ${rec.skills_loaded.join(', ')}` : ''}) spent ~$${spend.dollars.toFixed(2)}`);
    return g;
  });
  await mcp.close();
  writeFileSync(join(out, 'graded.jsonl'), graded.map(g => JSON.stringify(g)).join('\n') + '\n');
  writeFileSync(join(out, 'summary.md'), summary(graded, questions));
  console.log(`\n${readFileSync(join(out, 'summary.md'), 'utf8')}`);
  if (spend.abort) {
    console.error(`Stopped early: ${spend.abort}`);
    process.exitCode = 1;
  }
}

main().catch(e => {
  if (e instanceof Anthropic.AuthenticationError) console.error('Not signed in to the Claude API: run `ant auth login`, or set ANTHROPIC_API_KEY.');
  else if (e instanceof Anthropic.APIError) console.error(`API error ${e.status}: ${e.message}`);
  else console.error(e);
  process.exit(1);
});
