// Text checks for the question set: no API calls, so the test suite runs
// them too (each reference answer must pass its own checks).

const flags = 'i';

/** Every expect pattern matches and no reject pattern does. */
export function textChecks(q, answer) {
  const text = String(answer ?? '');
  const missing = (q.expect ?? []).filter(p => !new RegExp(p, flags).test(text));
  const rejected = (q.reject ?? []).filter(p => new RegExp(p, flags).test(text));
  return { ok: !missing.length && !rejected.length, missing, rejected };
}

/** Problems with the question set itself; empty when it is sound. */
// Several grader verdicts on one answer: it passes on a strict majority (a tie
// fails). The reason given is one from the winning side.
export function majority(verdicts) {
  const yes = verdicts.filter(v => v.pass);
  const pass = yes.length * 2 > verdicts.length;
  const side = pass ? yes : verdicts.filter(v => !v.pass);
  return { pass, reason: side[0]?.reason ?? '', votes: verdicts.map(v => v.pass) };
}

export function checkQuestionSet(questions) {
  const problems = [];
  const ids = new Set();
  for (const q of questions) {
    if (ids.has(q.id)) problems.push(`${q.id}: duplicate id`);
    ids.add(q.id);
    for (const field of ['id', 'kind', 'question', 'answer']) {
      if (!q[field]) problems.push(`${q.id ?? '?'}: no ${field}`);
    }
    if (!['fact', 'guardrail', 'analysis'].includes(q.kind)) problems.push(`${q.id}: unknown kind ${q.kind}`);
    if (q.kind !== 'fact' && !q.rubric) problems.push(`${q.id}: ${q.kind} questions need a rubric`);
    for (const p of [...(q.expect ?? []), ...(q.reject ?? [])]) {
      try { new RegExp(p, flags); } catch (e) { problems.push(`${q.id}: bad pattern ${p}: ${e.message}`); }
    }
    if (!(q.expect ?? []).length) problems.push(`${q.id}: no expect patterns`);
    // The reference answer must pass its own checks (unless it only
    // describes the shape of an answer rather than giving one).
    if (q.selfcheck !== false) {
      const r = textChecks(q, q.answer);
      if (!r.ok) problems.push(`${q.id}: reference answer fails its own checks (missing ${r.missing.join(' | ')}; rejected ${r.rejected.join(' | ')})`);
    }
  }
  return problems;
}
