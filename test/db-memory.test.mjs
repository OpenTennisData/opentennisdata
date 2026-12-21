import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryCap } from '../dist/db.js';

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
