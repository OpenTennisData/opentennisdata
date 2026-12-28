// The hosted server's limits end to end, behind a load balancer as it runs
// live. Skipped when no database is present.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dbPath } from '../dist/paths.js';

const skip = existsSync(dbPath()) ? false : `no database at ${dbPath()}`;
const CLAUDE = '160.79.104.10';
let http, base;
before(async () => {
  if (skip) return;
  Object.assign(process.env, {
    OPENTENNISDATA_TRUST_PROXY: '1',
    OPENTENNISDATA_RATE_LIMIT: '20', OPENTENNISDATA_APP_RATE_LIMIT: '100',
    OPENTENNISDATA_SQL_RATE_LIMIT: '1', OPENTENNISDATA_APP_SQL_RATE_LIMIT: '3',
    OPENTENNISDATA_QUEUE: '16',
  });
  const { serveHttp } = await import('../dist/http.js');
  http = await serveHttp({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${http.address().port}`;
});
after(() => http?.close());

const post = (from, body) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': from },
  body: JSON.stringify(body),
});
const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
const call = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const statuses = async (n, from, body) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push((await post(typeof from === 'function' ? from(i) : from, body)).status);
  return out;
};
const passed = xs => xs.filter(s => s === 200).length;

test('people who share Claude\'s addresses get its larger limit; everyone else keeps their own', { skip }, async () => {
  assert.equal(passed(await statuses(40, i => `160.79.104.${i + 1}`, ping)), 40);
  assert.equal(passed(await statuses(25, '203.0.113.1', ping)), 20);
  assert.equal(passed(await statuses(1, '203.0.113.2', ping)), 1, 'another address is not held up');
  const over = await statuses(70, CLAUDE, ping);
  assert.ok(passed(over) >= 60 && passed(over) < 70, `${passed(over)} of 70 after 40`);
  const res = await post(CLAUDE, ping);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) >= 1);
  assert.match((await res.json()).error.message, /^Rate limit: 100 requests a minute, shared by everyone who uses Claude\. Retry in \d+s\.$/);
});

test('each tool call in a batch counts, and a batch has a size limit', { skip }, async () => {
  const h2h = i => call('head_to_head', { player_a: 'Alcaraz', player_b: 'Sinner' }, i);
  const batch = n => Array.from({ length: n }, (_, i) => h2h(i));
  const tooMany = await post('203.0.113.3', batch(5));
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error.message, /At most 4 tool calls in one request/);
  const fine = await post('203.0.113.4', batch(4));
  assert.equal(fine.status, 200);
  assert.equal((await fine.json()).length, 4);
  assert.deepEqual(await statuses(6, '203.0.113.4', batch(4)), [200, 200, 200, 200, 429, 429]);
});

test('a burst from one caller is refused past its share; others and the health check still get answers', { skip }, async () => {
  const slow = (from, i) => post(from, call('player_matches', { player: ['Nadal', 'Djokovic', 'Federer', 'Agassi'][i % 4], limit: 50, page: i + 1 }, i));
  const burst = Array.from({ length: 12 }, (_, i) => slow('203.0.113.5', i));
  const other = await post('203.0.113.6', call('head_to_head', { player_a: 'Alcaraz', player_b: 'Sinner' }));
  const health = await fetch(`${base}/health`);
  assert.equal(other.status, 200);
  assert.equal(health.status, 200);
  assert.ok((await health.json()).data);
  const got = await Promise.all(burst);
  const refused = got.filter(r => r.status === 503);
  assert.ok(refused.length >= 1 && refused.length <= 8, `${refused.length} of 12 refused`);
  assert.match((await refused[0].json()).error.message, /busy/);
  assert.equal(passed(await statuses(1, '203.0.113.5', call('head_to_head', { player_a: 'Alcaraz', player_b: 'Sinner' }))), 1, 'its slots come back');
});

test('run_sql: Claude\'s users share a larger limit, and the message says whose it is', { skip }, async () => {
  const sql = async from => (await (await post(from, call('run_sql', { sql: 'SELECT 1 AS one' }))).json()).result;
  const chatgpt = '104.208.184.193';
  for (let i = 0; i < 3; i++) assert.ok(!(await sql(chatgpt)).isError);
  assert.match((await sql(chatgpt)).content[0].text, /run_sql takes 3 queries a minute for everyone who uses ChatGPT/);
  assert.ok(!(await sql('203.0.113.7')).isError);
  assert.match((await sql('203.0.113.7')).content[0].text, /run_sql takes 1 queries a minute per caller/);
});
