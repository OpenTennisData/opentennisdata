// Runs eval/run.mjs end to end against a local stand-in for the Messages API:
// the real tool loop, MCP tools, skill loading, grading, budget and summary,
// with no paid calls. Needs the database (skipped without one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DuckDBInstance } from '@duckdb/node-api';
import { dbPath } from '../dist/paths.js';
import { QUESTIONS } from '../eval/questions.mjs';

// The answers stop in June 2026, so the runner refuses a database that holds
// TennisMyLife's later matches: there, only the refusal is tested.
async function holdsTennisMyLife() {
  const db = await DuckDBInstance.create(dbPath(), { access_mode: 'READ_ONLY' });
  const c = await db.connect();
  try { return (await c.runAndReadAll("SELECT 1 FROM dataset_info WHERE key = 'tennismylife'")).currentRowCount > 0; } finally { c.closeSync(); db.closeSync(); }
}
const noDb = existsSync(dbPath()) ? false : `no database at ${dbPath()}`;
const later = !noDb && await holdsTennisMyLife();
const skip = noDb || (later && 'this database holds matches after the answers stop');
const run = promisify(execFile);

// Every turn reports 1,000 input and 200 output tokens: $0.008 on Opus 5.5.
const usage = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };

function fakeApi() {
  const seen = { requests: 0, toolResults: [], betas: new Set(), status: null };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.requests++;
      for (const b of String(req.headers['anthropic-beta'] ?? '').split(',')) if (b) seen.betas.add(b.trim());
      if (seen.status) {
        res.writeHead(seen.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
        return;
      }
      const p = JSON.parse(body);
      const reply = content => {
        const stop_reason = content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `msg_${seen.requests}`, type: 'message', role: 'assistant', model: p.model, content, stop_reason, stop_sequence: null, usage }));
      };
      // The grader asks for structured output.
      if (p.output_config?.format) return reply([{ type: 'text', text: JSON.stringify({ pass: true, reason: 'stand-in grader' }) }]);
      const q = QUESTIONS.find(x => x.question === p.messages[0].content);
      const last = p.messages.at(-1);
      if (typeof last.content === 'string') {
        // First turn: call a data tool, and load a skill when skills are offered.
        const calls = [{ type: 'tool_use', id: 'toolu_1', name: 'search_players', input: { query: 'Federer' } }];
        if (p.tools.some(t => t.name === 'load_skill')) calls.push({ type: 'tool_use', id: 'toolu_2', name: 'load_skill', input: { name: 'data-integrity-guardrails' } });
        return reply([{ type: 'text', text: 'Looking that up.' }, ...calls]);
      }
      seen.toolResults.push(...last.content.filter(b => b.type === 'tool_result'));
      return reply([{ type: 'text', text: q ? q.answer : 'unknown question' }]);
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

async function evalRun(url, args) {
  const out = mkdtempSync(join(tmpdir(), 'otd-eval-'));
  const env = { ...process.env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'stand-in', ANTHROPIC_AUTH_TOKEN: '' };
  const r = await run(process.execPath, ['eval/run.mjs', '--out', out, '--concurrency', '1', ...args], { env }).catch(e => e);
  const graded = existsSync(join(out, 'graded.jsonl'))
    ? readFileSync(join(out, 'graded.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
  const summary = existsSync(join(out, 'summary.md')) ? readFileSync(join(out, 'summary.md'), 'utf8') : '';
  return { code: r.code ?? 0, stdout: r.stdout, stderr: r.stderr, graded, summary };
}

test('the runner refuses a database with later matches, before any API call', { skip: noDb || (!later && 'this database has Tennis Abstract data only') }, async () => {
  const api = await fakeApi();
  try {
    const r = await evalRun(api.url, ['--only', 'F01']);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /matches after June 2026.*--no-tennismylife/);
    assert.equal(api.seen.requests, 0);
  } finally {
    api.server.close();
  }
});

test('the runner answers, uses tools and skills, grades and summarises', { skip }, async () => {
  const api = await fakeApi();
  try {
    const r = await evalRun(api.url, ['--only', 'F01,G01']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.graded.length, 4);
    for (const g of r.graded) assert.ok(g.pass, `${g.id} ${g.condition}: ${JSON.stringify(g.missing)} ${g.judge?.reason ?? ''}`);
    const skills = r.graded.filter(g => g.condition === 'skills');
    assert.ok(skills.every(g => g.skills_loaded.includes('data-integrity-guardrails')));
    assert.ok(r.graded.filter(g => g.condition === 'tools').every(g => g.skills_loaded.length === 0));
    // The real MCP result and the real SKILL.md went back to the model.
    assert.ok(api.seen.toolResults.some(t => /Roger Federer/.test(String(t.content))));
    assert.ok(api.seen.toolResults.some(t => /name: data-integrity-guardrails/.test(String(t.content))));
    // G01 has a rubric, so the grader ran for it; F01 has none.
    assert.ok(r.graded.find(g => g.id === 'G01').judge?.pass);
    assert.equal(r.graded.find(g => g.id === 'F01').judge, null);
    assert.ok(api.seen.betas.has('server-side-fallback-2026-07-01'));
    // Per condition: 2 answers × 2 turns + 1 grader call (G01) = 5 calls at $0.008.
    assert.match(r.summary, /Estimated cost, grading included \| \$0\.04 \| \$0\.04 \|/);
    assert.match(r.summary, /## Failures\n\nNone\./);
    // Projection: facts $0.016 a run, traps $0.024 (grader included), analyses
    // at the overall $0.020: 21×2×0.016 + 10×2×0.024 + 13×2×0.020 = $1.67.
    assert.match(r.summary, /Projected cost of all 44 questions\*\* in these conditions: about \$1\.67/);
  } finally {
    api.server.close();
  }
});

test('the runner takes a majority of grader votes', { skip }, async () => {
  const api = await fakeApi();
  try {
    const r = await evalRun(api.url, ['--only', 'G01', '--conditions', 'tools', '--votes', '3']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.graded[0].judge.votes, [true, true, true]);
    // 2 answer turns + 3 grader calls = 5 calls at $0.008.
    assert.match(r.summary, /Estimated cost, grading included \| \$0\.04 \|/);
  } finally {
    api.server.close();
  }
});

test('the runner stops starting calls at the budget', { skip }, async () => {
  const api = await fakeApi();
  try {
    const r = await evalRun(api.url, ['--only', 'F01,F02', '--budget', '0.01']);
    assert.equal(r.code, 0, r.stderr);
    const ran = r.graded.filter(g => !g.skipped);
    assert.equal(ran.length, 1, 'only the first run fits in $0.01');
    assert.equal(r.graded.filter(g => g.stop_reason === 'budget').length, 3);
    assert.equal(api.seen.requests, 2);
    assert.match(r.summary, /Not run:\*\* 3 of 4 \(the \$0\.01 budget was reached\)/);
  } finally {
    api.server.close();
  }
});

test('the runner stops at the first sign-in error', { skip }, async () => {
  const api = await fakeApi();
  api.seen.status = 401;
  try {
    const r = await evalRun(api.url, ['--only', 'F01,F02,F03']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Stopped early: API error 401/);
    assert.equal(api.seen.requests, 1, 'one failed call, then nothing');
    assert.equal(r.graded.filter(g => g.stop_reason === 'aborted').length, 5);
  } finally {
    api.server.close();
  }
});
