// Checks a running HTTP server under SQL load: how fast head_to_head answers
// alone, then while heavy run_sql queries keep the database busy, and what
// happened to those queries (stopped at the time limit, refused as busy or
// over the per-caller limit). Run it before offering run_sql on a hosted server.
//
//   node scripts/load-check.mjs [url] [--sql 6] [--rounds 10]
//
// url defaults to http://127.0.0.1:3030/mcp. It sends about 25 requests, so it
// stays inside the default limit of 60 requests a minute per caller.
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { sql: { type: 'string', default: '6' }, rounds: { type: 'string', default: '10' } },
});
const url = positionals[0] ?? 'http://127.0.0.1:3030/mcp';
const sqlCount = Number(values.sql);
const rounds = Number(values.rounds);
// Keeps every core busy until the server's time limit stops it.
const HEAVY = 'SELECT count(*) FROM range(200000) a, range(200000) b WHERE (a.range * b.range) % 7 = 3';

let id = 0;
async function callTool(name, args) {
  const t = performance.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const ms = Math.round(performance.now() - t);
  const body = await res.json().catch(() => ({}));
  if (res.status !== 200) return { ms, error: true, text: `HTTP ${res.status}: ${body?.error?.message ?? ''}` };
  if (body.error) return { ms, error: true, text: body.error.message };
  return { ms, error: !!body.result?.isError, text: (body.result?.content ?? []).map(c => c.text).join('\n') };
}

// A new pair each time: the server gives recent results from memory, which would hide the load.
const PLAYERS = ['Novak Djokovic', 'Rafael Nadal', 'Roger Federer', 'Andy Murray', 'Pete Sampras', 'Andre Agassi', 'Boris Becker', 'Stefan Edberg'];
const pairs = PLAYERS.flatMap((a, i) => PLAYERS.slice(i + 1).map(b => [a, b])).sort(() => Math.random() - 0.5);
let next = 0;
const h2h = () => {
  const [player_a, player_b] = pairs[next++ % pairs.length];
  return callTool('head_to_head', { player_a, player_b });
};
const median = xs => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const first = await h2h();
if (first.error) { console.error(`head_to_head failed: ${first.text}`); process.exit(1); }
const alone = [];
for (let i = 0; i < 5; i++) alone.push((await h2h()).ms);
console.log(`head_to_head alone: median ${median(alone)} ms, max ${Math.max(...alone)} ms`);

const t0 = performance.now();
const heavy = Array.from({ length: sqlCount }, () => callTool('run_sql', { sql: HEAVY }));
const loaded = [];
for (let i = 0; i < rounds; i++) {
  const r = await h2h();
  if (r.error) console.log(`  head_to_head failed under load: ${r.text}`);
  loaded.push(r.ms);
}
const during = Math.round(performance.now() - t0);
console.log(`head_to_head with ${sqlCount} heavy run_sql queries sent: median ${median(loaded)} ms, max ${Math.max(...loaded)} ms (${rounds} calls in ${during} ms)`);

const outcomes = {};
for (const r of await Promise.all(heavy)) {
  const kind = !r.error ? 'finished'
    : /longer than/.test(r.text) ? 'stopped at the time limit'
    : /is busy/.test(r.text) ? 'refused as busy'
    : /queries a minute/.test(r.text) ? 'over the per-caller limit'
    : /not found|Unknown tool/i.test(r.text) ? 'run_sql is off on this server'
    : `other: ${r.text.slice(0, 80)}`;
  (outcomes[kind] ??= []).push(r.ms);
}
for (const [kind, ms] of Object.entries(outcomes)) console.log(`run_sql ${kind}: ${ms.length} (after ${Math.min(...ms)}–${Math.max(...ms)} ms)`);
