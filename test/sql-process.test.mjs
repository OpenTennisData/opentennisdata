// run_sql against queries written to break it: out of the database, or over
// the limits. Runs on a tiny database made here, so it needs no tennis data.
// CI also runs this file inside a 1 GB container, the size of the hosted server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { TennisDb, sqlMemoryMb } from '../dist/db.js';
import { SqlProcess } from '../dist/sql.js';

const LIMITS = { maxRows: 500, timeoutMs: 20_000, memoryMb: 448, maxBytes: 1_000_000 };
const dir = mkdtempSync(join(tmpdir(), 'otd-sql-'));
let db;

before(async () => {
  const file = join(dir, 'tiny.duckdb');
  const instance = await DuckDBInstance.create(file);
  const conn = await instance.connect();
  await conn.run(`CREATE TABLE players AS SELECT 'atp:' || range AS player_id, 'Player ' || range AS name, range % 50 AS country FROM range(20000)`);
  conn.closeSync();
  instance.closeSync();
  db = await TennisDb.open(file);
});
after(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

const query = (sql, limits = {}) => db.readOnlyQuery(sql, { ...LIMITS, ...limits });
const players = async () => (await query('SELECT count(*) AS n FROM players')).rows[0].n;

test('an ordinary query answers, and the next one reuses the process', async () => {
  assert.deepEqual(await query('SELECT 1 AS one, NULL AS none'), { columns: ['one', 'none'], rows: [{ one: 1, none: null }], cut: null });
  const pid = db.sqlPid;
  assert.ok(pid && pid !== process.pid);
  assert.equal(await players(), 20000);
  assert.equal(db.sqlPid, pid);
});

test('a query that arrives while an idle process is being ended still answers', async () => {
  const p = new SqlProcess(join(dir, 'tiny.duckdb'));
  await p.query('SELECT 1 AS one', LIMITS);
  const first = p.pid;
  const ending = p.stop();
  assert.deepEqual((await p.query('SELECT 2 AS two', LIMITS)).rows, [{ two: 2 }]);
  assert.notEqual(p.pid, first);
  await ending;
  await p.stop();
  assert.equal(p.pid, undefined);
});

test('the threads setting reaches both databases', async () => {
  process.env.OPENTENNISDATA_DB_THREADS = '1';
  const one = await TennisDb.open(join(dir, 'tiny.duckdb'));
  delete process.env.OPENTENNISDATA_DB_THREADS;
  const sql = `SELECT value FROM duckdb_settings() WHERE name = 'threads'`;
  try {
    assert.equal(String((await one.one(sql)).value), '1');
    process.env.OPENTENNISDATA_DB_THREADS = '1';
    assert.equal(String((await one.readOnlyQuery(sql, LIMITS)).rows[0].value), '1');
  } finally {
    delete process.env.OPENTENNISDATA_DB_THREADS;
    one.close();
  }
});

test('a tool query given again comes from memory, unless asked fresh', async () => {
  const sql = 'SELECT random() AS r, $x AS x';
  const first = await db.one(sql, { x: 1 });
  assert.deepEqual(await db.one(sql, { x: 1 }), first);
  assert.notEqual((await db.one(sql, { x: 2 })).r, first.r);
  assert.notEqual((await db.one(sql, { x: 1 }, { fresh: true })).r, first.r);
});

test('columns with the same name are all kept', async () => {
  const r = await query('SELECT 1 AS a, 2 AS a');
  assert.deepEqual(r.columns, ['a', 'a:1']);
  assert.deepEqual(r.rows, [{ a: 1, 'a:1': 2 }]);
});

test('nothing gets out of the database, or changes it', async () => {
  const out = join(dir, 'out');
  process.env.OTD_TEST_SECRET = 'canary';
  for (const sql of [
    `SELECT * FROM read_csv('/etc/hosts')`,
    `SELECT content FROM read_text('/etc/hosts')`,
    `SELECT * FROM '/etc/hosts'`,
    `SELECT * FROM glob('/*')`,
    `SELECT * FROM query('SELECT * FROM read_text(''/etc/hosts'')')`,
    `SELECT * FROM read_csv('https://example.com/a.csv')`,
    `SELECT getenv('OTD_TEST_SECRET')`,
    `SELECT * FROM duckdb_secrets()`,
    `COPY (SELECT 1) TO '${out}.csv'`,
    `EXPORT DATABASE '${out}'`,
    `ATTACH '${out}.duckdb' AS x`,
    `INSTALL httpfs`,
    `LOAD httpfs`,
    `SET enable_external_access = true`,
    `PRAGMA enable_external_access = true`,
    `SET max_memory = '100GB'`,
    `SELECT 1; DROP TABLE players`,
    `SELECT 1 /* ; */ ; -- \n DELETE FROM players`,
    `DROP TABLE players`,
    `DELETE FROM players`,
    `WITH d AS (DELETE FROM players RETURNING *) SELECT * FROM d`,
    `EXPLAIN ANALYZE DELETE FROM players`,
    `CREATE TEMP TABLE t AS SELECT 1`,
    `CHECKPOINT`,
    `CALL pragma_version()`,
  ]) {
    await assert.rejects(query(sql), { name: 'Error' }, `refused: ${sql}`);
  }
  delete process.env.OTD_TEST_SECRET;
  for (const f of [out, `${out}.csv`, `${out}.duckdb`]) assert.ok(!existsSync(f), f);
  assert.equal(await players(), 20000);
});

test('an answer stops at the size cap', async () => {
  const rows = await query(`SELECT repeat('x', 400000 + (range % 3)::INT) AS a FROM range(400)`);
  assert.equal(rows.cut, 'size');
  assert.equal(rows.rows.length, 2);
  const wide = await query(`SELECT ${Array.from({ length: 1500 }, (_, i) => `range + ${i}`).join(', ')} FROM range(500)`);
  assert.equal(wide.cut, 'size');
  assert.ok(JSON.stringify(wide.rows).length < 1_100_000);
  await assert.rejects(query(`SELECT repeat('x', 60000000 + (random() * 2)::INT) AS a`), /One row is over the 1 MB/);
  const capped = await query('SELECT * FROM players', { maxRows: 5 });
  assert.deepEqual([capped.cut, capped.rows.length], ['rows', 5]);
});

test('work over the time limit is stopped, whatever it is', async () => {
  const deep = (open, close) => 'SELECT ' + open.repeat(900) + '1' + close.repeat(900);
  for (const sql of [
    'SELECT count(*) FROM range(200000) a, range(200000) b WHERE (a.range * b.range) % 7 = 3',
    'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t) SELECT count(*) FROM t',
    `SELECT levenshtein(repeat('ab', 60000 + (random() * 2)::INT), repeat('ba', 60000)) AS s`,
  ]) {
    const t = performance.now();
    await assert.rejects(query(sql, { timeoutMs: 500 }), /longer than 0.5s and was stopped/, sql);
    assert.ok(performance.now() - t < 10_000, `stopped late: ${sql}`);
  }
  // Slow to parse or plan: stopped or refused, but never past the limit.
  for (const sql of [deep('(', ')'), deep('[', ']'), `SELECT count(*) FROM ${Array.from({ length: 60 }, (_, i) => `players p${i}`).join(', ')}`]) {
    const t = performance.now();
    await query(sql, { timeoutMs: 500 }).catch(() => {});
    assert.ok(performance.now() - t < 10_000, `stopped late: ${sql.slice(0, 40)}`);
  }
  assert.equal(await players(), 20000);
});

test('work over the memory limit is stopped, and the next query starts afresh', async () => {
  for (const sql of [
    // Done while the query is prepared, where DuckDB's own cap does not count it.
    'SELECT list_sum(list_transform(range(30000000), lambda x: x % 7)) AS s',
    'SELECT len(list_sort(list_transform(range(20000000 + (random() * 2)::INT), lambda x: hash(x)))) AS s',
    `SELECT repeat('x', 400000000 + (random() * 2)::INT) AS a`,
    `SELECT len(string_agg(a.name || b.name, ',')) AS s FROM players a, (SELECT * FROM players LIMIT 3000) b`,
  ]) {
    await assert.rejects(query(sql), /too much memory|Out of Memory|over the 1 MB/, sql);
    assert.equal(await players(), 20000, `after: ${sql}`);
  }
});

test('the memory setting is a size, and enough to start with', () => {
  delete process.env.OPENTENNISDATA_SQL_MEMORY;
  assert.equal(sqlMemoryMb('448MB'), 448);
  process.env.OPENTENNISDATA_SQL_MEMORY = '1.5GB';
  assert.equal(sqlMemoryMb('448MB'), 1536);
  process.env.OPENTENNISDATA_SQL_MEMORY = '100MB';
  assert.throws(() => sqlMemoryMb('448MB'), /at least 256MB/);
  process.env.OPENTENNISDATA_SQL_MEMORY = 'lots';
  assert.throws(() => sqlMemoryMb('448MB'), /must be a size like 512MB/);
  delete process.env.OPENTENNISDATA_SQL_MEMORY;
});
