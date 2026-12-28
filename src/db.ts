import { existsSync } from 'node:fs';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { dbPath } from './paths.js';
import { BusyError, type SqlLimits, SqlProcess } from './sql.js';

export { BusyError, QueryError } from './sql.js';

export type Row = Record<string, unknown>;
export type Params = Record<string, string | number | boolean | null | undefined>;

export class NoDataError extends Error {
  constructor(path: string) {
    super(
      `No tennis database at ${path}. Build one from your own data files: ` +
      'npx opentennisdata sync --source <folder> (or set OPENTENNISDATA_HOME to the folder that holds tennis.duckdb). ' +
      'The hosted server has the data and needs no setup: https://mcp.opentennisdata.com/mcp',
    );
  }
}

const SIZE = /^(\d+(?:\.\d+)?)\s*(KB|MB|GB|KiB|MiB|GiB)$/i;

function sizeSetting(name: string, fallback: string): string {
  const v = (process.env[name] ?? fallback).trim();
  if (!SIZE.test(v)) throw new Error(`${name} must be a size like 512MB or 1GB (got "${v}").`);
  return v;
}

/**
 * The database's memory cap, from OPENTENNISDATA_DB_MEMORY (default 1GB). Set
 * it below the machine's memory: on a 1 GB server, 512MB.
 */
export const memoryCap = () => sizeSetting('OPENTENNISDATA_DB_MEMORY', '1GB');

/**
 * How many threads each database uses, from OPENTENNISDATA_DB_THREADS (default:
 * one per processor). On a server with less than one processor, 1 is faster:
 * sharing out small queries costs more than it saves.
 */
export function dbThreads(): number | null {
  const v = process.env['OPENTENNISDATA_DB_THREADS']?.trim();
  if (!v) return null;
  if (!/^[1-9]\d{0,2}$/.test(v)) throw new Error(`OPENTENNISDATA_DB_THREADS must be a whole number from 1 (got "${v}").`);
  return Number(v);
}

/** The memory limit of run_sql's own process in MB, from OPENTENNISDATA_SQL_MEMORY. */
export function sqlMemoryMb(fallback: string): number {
  const [, amount, unit] = SIZE.exec(sizeSetting('OPENTENNISDATA_SQL_MEMORY', fallback))!;
  const mb = Math.round(Number(amount) * { k: 1 / 1024, m: 1, g: 1024 }[unit![0]!.toLowerCase() as 'k' | 'm' | 'g']);
  if (mb < 256) throw new Error('OPENTENNISDATA_SQL_MEMORY must be at least 256MB: the process needs about half of that to start.');
  return mb;
}

/** Runs one task at a time, in order, and counts those running or waiting. */
class Lane {
  private queue: Promise<unknown> = Promise.resolve();
  pending = 0;

  run<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const next = this.queue.then(fn, fn).finally(() => { this.pending--; });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

// DuckDB JS values -> plain JSON: BIGINT/HUGEINT (count(*), sum()) -> number,
// DATE -> 'YYYY-MM-DD', TIMESTAMP -> ISO string, DECIMAL is a number already.
export function plain(v: unknown): unknown {
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) {
    const iso = v.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Row).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

/**
 * Opens the database READ-ONLY with every way out of it shut: no file or
 * network access (so run_sql cannot read local files or call out), no extension
 * loading, and the configuration locked so a query cannot `SET` any of that
 * back. The settings are global: later connections have them too.
 */
export async function openReadOnly(path: string, memory: string) {
  const instance = await DuckDBInstance.create(path, {
    access_mode: 'READ_ONLY',
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
  });
  const conn = await instance.connect();
  await conn.run("SET enable_external_access = false");
  await conn.run("SET allow_community_extensions = false");
  await conn.run(`SET max_memory = '${memory}'`);
  const threads = dbThreads();
  if (threads) await conn.run(`SET threads = ${threads}`);
  await conn.run("SET lock_configuration = true");
  return { instance, conn };
}

/**
 * The latest query results, up to `max` characters of JSON in all, oldest out
 * first. The data does not change while a database is open, so a result stays
 * right for as long as the TennisDb that holds it.
 */
export class Recent {
  private readonly entries = new Map<string, { rows: Row[]; size: number }>();
  private size = 0;
  constructor(private readonly max: number) {}

  /** A copy, so that callers may change what they get. */
  get(key: string): Row[] | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return structuredClone(hit.rows);
  }

  set(key: string, rows: Row[]) {
    const size = key.length + JSON.stringify(rows).length;
    if (size > this.max / 10 || this.entries.has(key)) return;
    this.entries.set(key, { rows: structuredClone(rows), size });
    this.size += size;
    for (const [oldest, e] of this.entries) {
      if (this.size <= this.max) break;
      this.entries.delete(oldest);
      this.size -= e.size;
    }
  }
}

/** The database the server reads. */
export class TennisDb {
  // The tools' own queries run here, one at a time. run_sql's queries run in a
  // process of their own (sql.ts), also one at a time, so a slow, heavy or
  // hostile one neither holds up a tool call nor takes the server down.
  private readonly tools = new Lane();
  private readonly sql = new Lane();
  private readonly sqlProcess: SqlProcess;
  // In memory only, and with nothing about who asked: the site's privacy page says so.
  private readonly recent = new Recent(16_000_000);
  private health?: Promise<DuckDBConnection>;
  private constructor(
    private readonly instance: DuckDBInstance,
    private readonly conn: DuckDBConnection,
    path: string,
  ) {
    this.sqlProcess = new SqlProcess(path);
  }

  static async open(path = dbPath()): Promise<TennisDb> {
    if (!existsSync(path)) throw new NoDataError(path);
    const { instance, conn } = await openReadOnly(path, memoryCap());
    return new TennisDb(instance, conn, path);
  }

  /**
   * A trusted query (written in this codebase) with named `$params`. A recent
   * result is given again, unless `fresh` asks the database.
   */
  async all<T extends Row = Row>(sql: string, params: Params = {}, { fresh = false } = {}): Promise<T[]> {
    // Bind only the params the SQL names: DuckDB rejects unused ones. Whole
    // names only: `$tour` must not count as used by `$tournament`.
    const used = Object.fromEntries(
      Object.entries(params).filter(([k, v]) => v !== undefined && new RegExp(`\\$${k}(?![A-Za-z0-9_])`).test(sql)),
    );
    const key = JSON.stringify([sql, used]);
    const known = fresh ? undefined : this.recent.get(key);
    if (known) return known as T[];
    return this.tools.run(async () => {
      const reader = await this.conn.runAndReadAll(sql, used as never);
      const rows = reader.getRowObjectsJS().map(r => plain(r) as T);
      this.recent.set(key, rows);
      return rows;
    });
  }

  async one<T extends Row = Row>(sql: string, params: Params = {}, opts: { fresh?: boolean } = {}): Promise<T | null> {
    return (await this.all<T>(sql, params, opts))[0] ?? null;
  }

  /**
   * An UNTRUSTED query (from run_sql): exactly one SELECT statement, run in its
   * own process under `limits`. When `maxPending` queries are already running
   * or waiting, it is refused at once with a BusyError.
   */
  readOnlyQuery(sql: string, limits: SqlLimits, maxPending = Infinity) {
    if (this.sql.pending >= maxPending) {
      return Promise.reject(new BusyError(
        `run_sql is busy: ${this.sql.pending} queries are running or waiting. Try again in a few seconds, or answer with the other tools.`,
      ));
    }
    return this.sql.run(() => this.sqlProcess.query(sql, limits));
  }

  /**
   * The data's version, asked of the database on a connection of its own: a
   * health check must not wait behind the tool calls.
   */
  async version(): Promise<string | null> {
    this.health ??= this.instance.connect();
    const reader = await (await this.health).runAndReadAll(`SELECT value FROM dataset_info WHERE key = 'version'`);
    return (reader.getRowObjectsJS()[0]?.['value'] as string | undefined) ?? null;
  }

  /** run_sql queries running or waiting. */
  get sqlPending() { return this.sql.pending; }

  /** The id of run_sql's process, while there is one. */
  get sqlPid() { return this.sqlProcess.pid; }

  close() {
    // A run_sql query still going may finish: its process holds its own copy open, and goes when idle.
    if (!this.sql.pending) void this.sqlProcess.stop();
    this.conn.closeSync();
    this.instance.closeSync();
  }
}
