import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Recent, dbThreads, memoryCap } from '../dist/db.js';

test('the database memory cap comes from OPENTENNISDATA_DB_MEMORY, and only as a size', () => {
  delete process.env.OPENTENNISDATA_DB_MEMORY;
  assert.equal(memoryCap(), '1GB');
  process.env.OPENTENNISDATA_DB_MEMORY = '512MB';
  assert.equal(memoryCap(), '512MB');
  for (const bad of ['lots', '512', "1GB'; SET enable_external_access = true; --"]) {
    process.env.OPENTENNISDATA_DB_MEMORY = bad;
    assert.throws(() => memoryCap(), /must be a size like 512MB/);
  }
  delete process.env.OPENTENNISDATA_DB_MEMORY;
});

test('the number of threads comes from OPENTENNISDATA_DB_THREADS, and only as a whole number', () => {
  delete process.env.OPENTENNISDATA_DB_THREADS;
  assert.equal(dbThreads(), null);
  process.env.OPENTENNISDATA_DB_THREADS = '2';
  assert.equal(dbThreads(), 2);
  for (const bad of ['0', '-1', '1.5', 'all', '1; SET enable_external_access = true']) {
    process.env.OPENTENNISDATA_DB_THREADS = bad;
    assert.throws(() => dbThreads(), /must be a whole number/);
  }
  delete process.env.OPENTENNISDATA_DB_THREADS;
});

test('recent results: copies, the oldest out first, and never over the limit', () => {
  const recent = new Recent(1000);
  const rows = [{ name: 'a', list: [1] }];
  recent.set('a', rows);
  rows[0].list.push(2);
  recent.get('a')[0].name = 'changed';
  assert.deepEqual(recent.get('a'), [{ name: 'a', list: [1] }]);
  recent.set('too big', [{ x: 'x'.repeat(200) }]);
  assert.equal(recent.get('too big'), undefined);
  recent.set('b', [{ x: 'b' }]);
  for (let i = 0; i < 100; i++) { recent.set(`n${i}`, [{ x: 'x'.repeat(60) }]); recent.get('a'); }
  assert.ok(recent.get('a'), 'in use, so kept');
  assert.equal(recent.get('b'), undefined, 'unused, so dropped');
  assert.equal(recent.get('n0'), undefined);
  assert.ok(recent.get('n99'));
});
