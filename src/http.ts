import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { RateLimiter, Slots, addressOf, callerAt } from './callers.js';
import { sqlMemoryMb } from './db.js';
import { VERSION, createServer, database } from './server.js';

// The hosted server: stateless Streamable HTTP at /mcp. Each request gets its
// own McpServer and transport; the database is shared and read-only.
//
// Limits (environment):
//   OPENTENNISDATA_RATE_LIMIT   requests per minute per caller (default 60); each tool call in a batch counts
//   OPENTENNISDATA_APP_RATE_LIMIT  the same for Claude and for ChatGPT, each shared by its users (default 600; callers.ts)
//   OPENTENNISDATA_QUEUE        most tool calls running or waiting at once (default 60); more are refused as busy.
//                               One caller may hold a quarter of them, Claude or ChatGPT three quarters
//   OPENTENNISDATA_TRUST_PROXY  "1" behind one load balancer: the caller is the last X-Forwarded-For entry
//   OPENTENNISDATA_HOSTED_SQL   "off" to leave run_sql out
//   OPENTENNISDATA_SQL_ROWS     run_sql row cap (default 500)
//   OPENTENNISDATA_SQL_TIMEOUT_MS  run_sql time limit (default 5000)
//   OPENTENNISDATA_SQL_RATE_LIMIT  run_sql queries per minute per caller (default 10)
//   OPENTENNISDATA_APP_SQL_RATE_LIMIT  the same for Claude and for ChatGPT, each shared by its users (default 60)
//   OPENTENNISDATA_SQL_QUEUE    most run_sql queries running or waiting at once (default 4); more are refused as busy
//   OPENTENNISDATA_SQL_MEMORY   memory for run_sql's own process (default 448MB, which fits a 1 GB server)
// run_sql runs in that process, so it never holds up the other tools or takes
// them down (sql.ts). The other tools' cap is OPENTENNISDATA_DB_MEMORY,
// and OPENTENNISDATA_DB_THREADS sets how many threads both use (db.ts).

const MAX_BODY = 1 << 20;

export interface HttpOptions { port: number; host: string }

export async function serveHttp(opts: HttpOptions) {
  const setting = (name: string, fallback: number) => {
    const n = Number(process.env[name] ?? fallback);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number (got "${process.env[name]}").`);
    return n;
  };
  const perMinute = setting('OPENTENNISDATA_RATE_LIMIT', 60);
  const appPerMinute = setting('OPENTENNISDATA_APP_RATE_LIMIT', 600);
  const sqlPerMinute = setting('OPENTENNISDATA_SQL_RATE_LIMIT', 10);
  const appSqlPerMinute = setting('OPENTENNISDATA_APP_SQL_RATE_LIMIT', 60);
  const atOnce = Math.max(4, setting('OPENTENNISDATA_QUEUE', 60));
  const trustProxy = process.env['OPENTENNISDATA_TRUST_PROXY'] === '1';
  const serverOpts = {
    sql: process.env['OPENTENNISDATA_HOSTED_SQL'] !== 'off',
    sqlMaxRows: Number(process.env['OPENTENNISDATA_SQL_ROWS'] ?? 500),
    sqlTimeoutMs: Number(process.env['OPENTENNISDATA_SQL_TIMEOUT_MS'] ?? 5000),
    sqlMemoryMb: sqlMemoryMb('448MB'),
    sqlMaxPending: Number(process.env['OPENTENNISDATA_SQL_QUEUE'] ?? 4),
  };
  const limiter = new RateLimiter();
  const sqlLimiter = new RateLimiter();
  const slots = new Slots(atOnce);
  await database(); // fail at start, not on the first request, if there is no data

  const http = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') {
        const db = await database();
        return json(res, 200, { ok: true, server: VERSION, data: await db.version() });
      }
      if (url.pathname !== '/mcp') return json(res, 404, { error: 'Not found. The MCP endpoint is /mcp.' });
      if (req.method !== 'POST') {
        // Stateless: no server-initiated stream, no sessions to delete.
        res.setHeader('Allow', 'POST');
        return json(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: POST JSON-RPC to /mcp.' }, id: null });
      }
      const { key, app } = callerAt(addressOf(req, trustProxy));
      const limit = app ? appPerMinute : perMinute;
      const shared = app ? `, shared by everyone who uses ${app}` : '';
      const refuse = (status: number, seconds: number, message: string) => {
        res.setHeader('Retry-After', String(seconds));
        json(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null });
      };
      const overLimit = (n?: number) => {
        const seconds = Math.ceil(limiter.take(key, limit, n) / 1000);
        if (seconds > 0) refuse(429, seconds, `Rate limit: ${limit} requests a minute${shared}. Retry in ${seconds}s.`);
        return seconds > 0;
      };
      if (overLimit()) return;
      const body = await readJson(req);
      // One request can carry a batch of tool calls: each counts, against both limits.
      const calls = (Array.isArray(body) ? body : [body]).filter(m => (m as { method?: unknown } | null)?.method === 'tools/call').length;
      const share = Math.floor(atOnce * (app ? 0.75 : 0.25));
      if (calls > share) {
        return json(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: `At most ${share} tool calls in one request.` }, id: null });
      }
      if (calls > 1 && overLimit(calls - 1)) return;
      if (calls) {
        if (res.destroyed) return; // the caller has gone, and 'close' may not fire again
        if (!slots.take(key, share, calls)) return refuse(503, 5, 'The server is busy. Try again in a few seconds.');
        res.once('close', () => slots.free(key, calls));
      }
      const sqlLimit = app ? appSqlPerMinute : sqlPerMinute;
      const server = createServer({
        ...serverOpts,
        sqlLimit: sqlLimit > 0 ? { perMinute: sqlLimit, who: app && `for everyone who uses ${app}`, take: () => sqlLimiter.take(key, sqlLimit) } : undefined,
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
  process.stderr.write(`opentennisdata: MCP over Streamable HTTP at http://${opts.host}:${opts.port}/mcp (${perMinute}/min per caller, ${appPerMinute} for Claude and ChatGPT each, ${atOnce} tool calls at once; run_sql ${serverOpts.sql ? `on: ${sqlPerMinute}/min per caller, ${appSqlPerMinute} for Claude and ChatGPT each, ${serverOpts.sqlMaxPending} at once` : 'off'})\n`);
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
