import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { sqlMemoryMb } from './db.js';
import { VERSION, createServer, database } from './server.js';

// The hosted server: stateless Streamable HTTP at /mcp. Each request gets its
// own McpServer and transport; the database is shared and read-only.
//
// Limits (environment):
//   OPENTENNISDATA_RATE_LIMIT   requests per minute per caller (default 60)
//   OPENTENNISDATA_TRUST_PROXY  "1" behind one load balancer: the caller is the last X-Forwarded-For entry
//   OPENTENNISDATA_HOSTED_SQL   "off" to leave run_sql out
//   OPENTENNISDATA_SQL_ROWS     run_sql row cap (default 500)
//   OPENTENNISDATA_SQL_TIMEOUT_MS  run_sql time limit (default 5000)
//   OPENTENNISDATA_SQL_RATE_LIMIT  run_sql queries per minute per caller (default 10)
//   OPENTENNISDATA_SQL_QUEUE    most run_sql queries running or waiting at once (default 4); more are refused as busy
//   OPENTENNISDATA_SQL_MEMORY   memory for run_sql's own process (default 448MB, which fits a 1 GB server)
// run_sql runs in that process, so it never holds up the other tools or takes
// them down (sql.ts). The other tools' cap is OPENTENNISDATA_DB_MEMORY,
// and OPENTENNISDATA_DB_THREADS sets how many threads both use (db.ts).

const MAX_BODY = 1 << 20;

export interface HttpOptions { port: number; host: string }

export async function serveHttp(opts: HttpOptions) {
  const perMinute = Number(process.env['OPENTENNISDATA_RATE_LIMIT'] ?? 60);
  const trustProxy = process.env['OPENTENNISDATA_TRUST_PROXY'] === '1';
  const serverOpts = {
    sql: process.env['OPENTENNISDATA_HOSTED_SQL'] !== 'off',
    sqlMaxRows: Number(process.env['OPENTENNISDATA_SQL_ROWS'] ?? 500),
    sqlTimeoutMs: Number(process.env['OPENTENNISDATA_SQL_TIMEOUT_MS'] ?? 5000),
    sqlMemoryMb: sqlMemoryMb('448MB'),
    sqlMaxPending: Number(process.env['OPENTENNISDATA_SQL_QUEUE'] ?? 4),
  };
  const sqlPerMinute = Number(process.env['OPENTENNISDATA_SQL_RATE_LIMIT'] ?? 10);
  const limiter = new RateLimiter(perMinute);
  const sqlLimiter = new RateLimiter(sqlPerMinute);
  await database(); // fail at start, not on the first request, if there is no data

  const http = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        const db = await database();
        const v = await db.one<{ value: string }>(`SELECT value FROM dataset_info WHERE key = 'version'`, {}, { fresh: true });
        return json(res, 200, { ok: true, server: VERSION, data: v?.value ?? null });
      }
      if (url.pathname !== '/mcp') return json(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' });
      if (req.method !== 'POST') {
        // Stateless: no server-initiated stream, no sessions to delete.
        res.setHeader('Allow', 'POST');
        return json(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: POST JSON-RPC to /mcp.' }, id: null });
      }
      const caller = callerOf(req, trustProxy);
      const wait = limiter.take(caller);
      if (wait > 0) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        return json(res, 429, { jsonrpc: '2.0', error: { code: -32000, message: `Rate limit: ${perMinute} requests a minute. Retry in ${Math.ceil(wait / 1000)}s.` }, id: null });
      }
      const body = await readJson(req);
      const server = createServer({
        ...serverOpts,
        sqlLimit: sqlPerMinute > 0 ? { perMinute: sqlPerMinute, take: () => sqlLimiter.take(caller) } : undefined,
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) {
        const tooBig = e instanceof BodyError;
        json(res, tooBig ? 413 : 400, { jsonrpc: '2.0', error: { code: -32700, message: e instanceof Error ? e.message : 'Bad request' }, id: null });
      }
    }
  });
  await new Promise<void>(resolve => http.listen(opts.port, opts.host, resolve));
  process.stderr.write(`opentennisdata: MCP over Streamable HTTP at http://${opts.host}:${opts.port}/mcp (${perMinute}/min per caller, run_sql ${serverOpts.sql ? `on: ${sqlPerMinute}/min per caller, ${serverOpts.sqlMaxPending} at once` : 'off'})\n`);
  return http;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

class BodyError extends Error {}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BodyError('Request body over 1 MB.');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { throw new Error('Body is not valid JSON.'); }
}

/**
 * The caller's address, for the rate limit. Behind one load balancer
 * (OPENTENNISDATA_TRUST_PROXY=1) it is the last X-Forwarded-For entry, the one
 * the load balancer added: earlier entries come from the client and can be forged.
 */
export function callerOf(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    const last = (Array.isArray(fwd) ? fwd.join(',') : fwd ?? '').split(',').map(s => s.trim()).filter(Boolean).at(-1);
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/** A token bucket per caller: `perMinute` requests, refilled continuously. */
class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMinute: number) {}

  /** 0 when the request may go ahead, else milliseconds to wait. */
  take(key: string): number {
    if (!(this.perMinute > 0)) return 0;
    const now = Date.now();
    const rate = this.perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: now };
    b.tokens = Math.min(this.perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    this.buckets.set(key, b);
    if (this.buckets.size > 50_000) this.prune(now);
    if (b.tokens >= 1) { b.tokens -= 1; return 0; }
    return Math.ceil((1 - b.tokens) / rate);
  }

  private prune(now: number) {
    for (const [k, b] of this.buckets) if (now - b.at > 120_000) this.buckets.delete(k);
  }
}
