import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { CHATGPT, CLAUDE } from './app-addresses.js';

// Who a request counts for, and the hosted server's limits.
//
// Claude and ChatGPT connect from their own servers, so everyone who uses them
// arrives from the same few addresses. A limit per address would let a handful
// of people block all the others. Each of the two therefore has one larger
// allowance that its users share. ChatGPT also sends an anonymous id for each
// user: the server does not read it, as the site's privacy page says.

export type App = 'Claude' | 'ChatGPT';
/** `key` is what the limits count by. */
export interface Caller { key: string; app?: App }

function blockList(ranges: readonly string[]): BlockList {
  const list = new BlockList();
  for (const r of ranges) {
    const [address, bits] = r.split('/') as [string, string];
    list.addSubnet(address, Number(bits), isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}
const APPS: [App, BlockList][] = [['Claude', blockList(CLAUDE)], ['ChatGPT', blockList(CHATGPT)]];

/**
 * The address a request comes from. Behind one load balancer
 * (OPENTENNISDATA_TRUST_PROXY=1) it is the last X-Forwarded-For entry, the one
 * the load balancer added: earlier entries come from the client and can be forged.
 */
export function addressOf(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const last = (Array.isArray(fwd) ? fwd.join(',') : fwd ?? '').split(',').map(s => s.trim()).filter(Boolean).at(-1);
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function callerAt(address: string): Caller {
  const ip = address.replace(/^::ffff:(?=\d+\.)/i, '');
  const family = isIP(ip);
  if (!family) return { key: ip };
  const app = APPS.find(([, list]) => list.check(ip, family === 6 ? 'ipv6' : 'ipv4'))?.[0];
  if (app) return { key: app, app };
  return { key: family === 6 ? network(ip) : ip };
}

/** An IPv6 address's /64: one household or server has all of it, and can use a new address each time. */
function network(ip: string): string {
  const [head = '', tail] = ip.split('%')[0]!.split('::');
  const left = head.split(':').filter(Boolean);
  const right = (tail ?? '').split(':').filter(Boolean);
  // An IPv4 ending ("::1.2.3.4") stands for two groups.
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length - (right.at(-1)?.includes('.') ? 1 : 0);
  const groups = [...left, ...Array<string>(Math.max(0, zeros)).fill('0'), ...right];
  return `${groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

/** A token bucket per caller: `perMinute` requests, refilled continuously. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  /** 0 when `n` more may go ahead, else milliseconds to wait. A `perMinute` of 0 is no limit. */
  take(key: string, perMinute: number, n = 1): number {
    if (!(perMinute > 0)) return 0;
    const now = Date.now();
    const rate = perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    this.buckets.set(key, b);
    if (this.buckets.size > 50_000) this.prune(now);
    if (b.tokens >= n) { b.tokens -= n; return 0; }
    return Math.ceil((n - b.tokens) / rate);
  }

  private prune(now: number) {
    for (const [k, b] of this.buckets) if (now - b.at > 120_000) this.buckets.delete(k);
  }
}

/** Tool calls being answered or waiting, in all and per caller. */
export class Slots {
  private readonly held = new Map<string, number>();
  private total = 0;
  constructor(private readonly max: number) {}

  /** Takes `n` slots, unless that is over the total or over the caller's `share`. */
  take(key: string, share: number, n: number): boolean {
    const mine = this.held.get(key) ?? 0;
    if (this.total + n > this.max || mine + n > share) return false;
    this.held.set(key, mine + n);
    this.total += n;
    return true;
  }

  free(key: string, n: number) {
    const left = (this.held.get(key) ?? 0) - n;
    if (left > 0) this.held.set(key, left); else this.held.delete(key);
    this.total -= n;
  }
}
