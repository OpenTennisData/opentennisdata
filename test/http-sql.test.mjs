// The HTTP server end to end: run_sql's per-caller limit, apart from the
// general one. Skipped when no database is present.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dbPath } from '../dist/paths.js';

const skip = existsSync(dbPath()) ? false : `no database at ${dbPath()}`;
let http;
after(() => http?.close());

test('run_sql has its own per-caller limit; the other tools keep the general one', { skip }, async () => {
  process.env.OPENTENNISDATA_RATE_LIMIT = '100';
  process.env.OPENTENNISDATA_SQL_RATE_LIMIT = '2';
  const { serveHttp } = await import('../dist/http.js');
  http = await serveHttp({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  let id = 0;
  const callTool = async (name, args) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    return { ...result, text: result.content.map(c => c.text).join('\n') };
  };
  const sql = () => callTool('run_sql', { sql: 'SELECT 1 AS one' });
  assert.ok(!(await sql()).isError);
  assert.ok(!(await sql()).isError);
  const refused = await sql();
  assert.equal(refused.isError, true);
  assert.match(refused.text, /run_sql takes 2 queries a minute per caller/);
  const h2h = await callTool('head_to_head', { player_a: 'Alcaraz', player_b: 'Sinner' });
  assert.ok(!h2h.isError, h2h.text);
});
