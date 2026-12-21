import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callerOf } from '../dist/http.js';

const req = (forwarded, address = '10.0.0.5') => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  socket: { remoteAddress: address },
});

test('behind a load balancer the caller is the address it added, not one the client sent', () => {
  assert.equal(callerOf(req('203.0.113.9'), true), '203.0.113.9');
  // A client that sends its own X-Forwarded-For cannot pick its rate-limit bucket.
  assert.equal(callerOf(req('198.51.100.1, 203.0.113.9'), true), '203.0.113.9');
  assert.equal(callerOf(req(['198.51.100.1', '203.0.113.9']), true), '203.0.113.9');
  assert.equal(callerOf(req(undefined), true), '10.0.0.5');
  assert.equal(callerOf(req(' , '), true), '10.0.0.5');
  // Without a trusted proxy the header is ignored.
  assert.equal(callerOf(req('203.0.113.9'), false), '10.0.0.5');
});
