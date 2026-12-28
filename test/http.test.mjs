import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { CHATGPT, CLAUDE } from '../dist/app-addresses.js';
import { RateLimiter, Slots, addressOf, callerAt } from '../dist/callers.js';

const req = (forwarded, address = '10.0.0.5') => ({
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  socket: { remoteAddress: address },
});

test('behind a load balancer the caller is the address it added, not one the client sent', () => {
  assert.equal(addressOf(req('203.0.113.9'), true), '203.0.113.9');
  // A client that sends its own X-Forwarded-For cannot pick its rate-limit bucket.
  assert.equal(addressOf(req('198.51.100.1, 203.0.113.9'), true), '203.0.113.9');
  assert.equal(addressOf(req(['198.51.100.1', '203.0.113.9']), true), '203.0.113.9');
  assert.equal(addressOf(req(undefined), true), '10.0.0.5');
  assert.equal(addressOf(req(' , '), true), '10.0.0.5');
  // Without a trusted proxy the header is ignored.
  assert.equal(addressOf(req('203.0.113.9'), false), '10.0.0.5');
});

test('nobody gets the larger limit by claiming to come from Claude or ChatGPT', () => {
  assert.equal(callerAt(addressOf(req('160.79.104.10, 203.0.113.9'), true)).app, undefined);
  assert.equal(callerAt(addressOf(req('160.79.104.10', '203.0.113.9'), false)).app, undefined);
});

test('Claude and ChatGPT are one caller each, whichever of their addresses a request uses', () => {
  for (const ip of ['160.79.104.1', '160.79.111.254', '153.61.208.7', '153.61.223.255', '::ffff:160.79.104.1']) {
    assert.deepEqual(callerAt(ip), { key: 'Claude', app: 'Claude' }, ip);
  }
  for (const range of CHATGPT) assert.deepEqual(callerAt(range.split('/')[0]), { key: 'ChatGPT', app: 'ChatGPT' }, range);
  for (const ip of ['160.79.112.1', '153.61.224.0', '203.0.113.9']) assert.deepEqual(callerAt(ip), { key: ip }, ip);
  assert.deepEqual(callerAt('unknown'), { key: 'unknown' });
});

test('the published ranges are well formed and none is very wide', () => {
  assert.ok(CLAUDE.length >= 1 && CHATGPT.length >= 100);
  for (const r of [...CLAUDE, ...CHATGPT]) {
    const [address, bits] = r.split('/');
    assert.ok(isIP(address), r);
    assert.ok(Number(bits) >= (isIP(address) === 4 ? 16 : 32), r);
  }
});

test('an IPv6 network counts as one caller, however its addresses are written', () => {
  const key = '2001:db8:0:1::/64';
  for (const ip of ['2001:db8:0:1::1', '2001:db8:0:1:ffff::', '2001:0DB8:0000:0001:0:0:0:5', '2001:db8::1:0:0:0:9', '2001:db8:0:1::192.0.2.1']) {
    assert.equal(callerAt(ip).key, key, ip);
  }
  assert.notEqual(callerAt('2001:db8:0:2::1').key, key);
  assert.equal(callerAt('::1').key, '0:0:0:0::/64');
  assert.equal(callerAt('::ffff:203.0.113.9').key, '203.0.113.9', 'an IPv4 caller on an IPv6 socket');
});

test('the rate limiter counts per caller and several at a time; 0 is no limit', () => {
  const limiter = new RateLimiter();
  assert.equal(limiter.take('a', 10, 8), 0);
  const wait = limiter.take('a', 10, 5);
  assert.ok(wait > 17_000 && wait <= 18_000, `3 short at 10 a minute is 18 s, got ${wait}`);
  assert.equal(limiter.take('a', 10, 2), 0, 'a refusal uses nothing up');
  assert.equal(limiter.take('b', 10, 10), 0);
  for (let i = 0; i < 100; i++) assert.equal(limiter.take('c', 0), 0);
});

test('no caller can hold all the slots, and freed slots can be used again', () => {
  const slots = new Slots(8);
  assert.ok(slots.take('a', 2, 2));
  assert.ok(!slots.take('a', 2, 1), 'over its share');
  assert.ok(slots.take('Claude', 6, 6));
  assert.ok(!slots.take('b', 2, 1), 'full');
  slots.free('a', 1);
  assert.ok(slots.take('b', 2, 1));
  slots.free('Claude', 6);
  assert.ok(slots.take('a', 2, 1));
});
