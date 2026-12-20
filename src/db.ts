import { existsSync } from 'node:fs';
import { DuckDBConnection, DuckDBInstance, StatementType } from '@duckdb/node-api';
import { dbPath } from './paths.js';

export type Row = Record<string, unknown>;
export type Params = Record<string, string | number | boolean | null | undefined>;

export class NoDataError extends Error {
  constructor(path: string) {
    super(
      `No tennis database at ${path}. Run \`npx opentennisdata sync\` first ` +
      '(or set OPENTENNISDATA_HOME to the folder that holds tennis.duckdb).',
    );
  }
}

export class QueryError extends Error {}

// DuckDB JS values -> plain JSON: BIGINT/HUGEINT (count(*), sum()) -> number,
// DATE -> 'YYYY-MM-DD', TIMESTAMP -> ISO string, DECIMAL is a number already.
function plain(v: unknown): unknown {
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
 * The database the server reads, opened READ-ONLY with every way out of it
 * shut: no file or network access (so `query_sql` cannot read local files or
 * call out), no extension loading, and the configuration locked so a query
 * cannot `SET` any of that back.
 */
export class TennisDb {
  // One connection, one query at a time: the HTTP server can take requests
  // concurrently, and a query_sql timeout interrupts the connection, which
  // must only ever stop the query that timed out.
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(private readonly instance: DuckDBInstance, private readonly conn: DuckDBConnection) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  static async open(path = dbPath()): Promise<TennisDb> {
    if (!existsSync(path)) throw new NoDataError(path);
    const instance = await DuckDBInstance.create(path, {
      access_mode: 'READ_ONLY',
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
    });
    const conn = await instance.connect();
    await conn.run("SET enable_external_access = false");
    await conn.run("SET allow_community_extensions = false");
    await conn.run("SET max_memory = '1GB'");
    await conn.run("SET lock_configuration = true");
    return new TennisDb(instance, conn);
  }

  /** A trusted query (written in this codebase) with named `$params`. */
  async all<T extends Row = Row>(sql: string, params: Params = {}): Promise<T[]> {
    // Bind only the params the SQL names: DuckDB rejects unused ones. Whole
    // names only: `$tour` must not count as used by `$tournament`.
    const used = Object.fromEntries(
      Object.entries(params).filter(([k, v]) => v !== undefined && new RegExp(`\\$${k}(?![A-Za-z0-9_])`).test(sql)),
    );
    return this.serial(async () => {
      const reader = await this.conn.runAndReadAll(sql, used as never);
      return reader.getRowObjectsJS().map(r => plain(r) as T);
    });
  }

  async one<T extends Row = Row>(sql: string, params: Params = {}): Promise<T | null> {
    return (await this.all<T>(sql, params))[0] ?? null;
  }

  /**
   * An UNTRUSTED query (from `query_sql`): exactly one SELECT statement, run
   * with a row cap and a time limit. The database is read-only and external
   * access is off (see open), so the statement-type check is a clear error
   * message more than the safety net.
   */
  readOnlyQuery(sql: string, maxRows: number, timeoutMs: number) {
    return this.serial(() => this.runReadOnly(sql, maxRows, timeoutMs));
  }

  private async runReadOnly(sql: string, maxRows: number, timeoutMs: number) {
    const extracted = await this.conn.extractStatements(sql).catch(e => {
      throw new QueryError(String(e?.message ?? e));
    });
    if (extracted.count !== 1) throw new QueryError(`Send exactly one statement (got ${extracted.count}).`);
    const stmt = await extracted.prepare(0).catch(e => { throw new QueryError(String(e?.message ?? e)); });
    if (stmt.statementType !== StatementType.SELECT) {
      stmt.destroySync();
      throw new QueryError('Only SELECT queries are allowed (WITH … SELECT, FROM …, PIVOT and DESCRIBE are SELECTs too).');
    }
    stmt.destroySync();
    const timer = setTimeout(() => this.conn.interrupt(), timeoutMs);
    try {
      const reader = await this.conn.runAndReadUntil(sql, maxRows + 1);
      const rows = reader.getRowObjectsJS().map(r => plain(r) as Row);
      return { columns: reader.columnNames(), rows: rows.slice(0, maxRows), truncated: rows.length > maxRows };
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      throw new QueryError(/interrupt/i.test(msg) ? `Query took longer than ${timeoutMs / 1000}s and was stopped.` : msg);
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    this.conn.closeSync();
    this.instance.closeSync();
  }
}
