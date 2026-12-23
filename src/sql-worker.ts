import { type DuckDBInstance, JSDuckDBValueConverter, StatementType } from '@duckdb/node-api';
import { openReadOnly, plain } from './db.js';
import type { SqlAnswer, SqlJob, SqlReply } from './sql.js';

// The process run_sql's queries run in (see sql.ts), started as
//   node sql-worker.js <database file> <memory limit in MB>
// It answers one query at a time over the IPC channel. The parent kills it over
// the time limit; it kills itself over the memory limit.

const [dbFile, memoryArg] = process.argv.slice(2) as [string, string];
const limit = Number(memoryArg) * 1024 * 1024;

const send = (reply: SqlReply) => process.send!(reply);
// At once, without waiting for DuckDB's threads to wind down.
const die = () => process.kill(process.pid, 'SIGKILL');

async function answer(instance: DuckDBInstance, { sql, maxRows, maxBytes }: SqlJob): Promise<SqlAnswer> {
  const conn = await instance.connect();
  try {
    const extracted = await conn.extractStatements(sql);
    if (extracted.count !== 1) throw new Error(`Send exactly one statement (got ${extracted.count}).`);
    const stmt = await extracted.prepare(0);
    // The database is read-only and shut off from files and the network, so
    // this check is a clear error message more than the safety net.
    if (stmt.statementType !== StatementType.SELECT) {
      throw new Error('Only SELECT queries are allowed (WITH … SELECT, FROM …, PIVOT and DESCRIBE are SELECTs too).');
    }
    // Streamed, and read row by row, so an answer over the size cap is never built.
    const result = await stmt.stream();
    try {
      const columns = result.deduplicatedColumnNames();
      const rows: SqlAnswer['rows'] = [];
      let bytes = 0;
      for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
        for (let i = 0; i < chunk.rowCount; i++) {
          if (rows.length === maxRows) return { columns, rows, cut: 'rows' };
          const values = chunk.convertRowValues(i, JSDuckDBValueConverter);
          const row = Object.fromEntries(columns.map((c, j) => [c, plain(values[j])]));
          bytes += Buffer.byteLength(JSON.stringify(row));
          if (bytes > maxBytes) {
            if (rows.length) return { columns, rows, cut: 'size' };
            throw new Error(`One row is over the ${maxBytes / 1e6} MB an answer may hold. Select fewer or shorter columns.`);
          }
          rows.push(row);
        }
      }
      return { columns, rows, cut: null };
    } finally {
      result.closeSync();
    }
  } finally {
    conn.closeSync();
  }
}

async function main() {
  // DuckDB gets about half: the rest is Node itself, and what DuckDB does not count.
  const { instance, conn } = await openReadOnly(dbFile, `${Math.round(Number(memoryArg) * 0.55)}MB`);
  conn.closeSync();
  process.on('message', async (job: SqlJob) => {
    const watch = setInterval(() => { if (process.memoryUsage.rss() > limit) die(); }, 10);
    const reply = await answer(instance, job).then(
      a => ({ kind: 'answer' as const, answer: a }),
      e => ({ kind: 'error' as const, message: String(e?.message ?? e) }),
    );
    clearInterval(watch);
    // Memory is not always handed back: start fresh rather than let the next query pay for this one.
    send({ ...reply, retire: process.memoryUsage.rss() > limit / 2 });
  });
  send({ kind: 'ready' });
}

process.on('disconnect', die); // the server is gone
main().catch(e => { process.send!({ kind: 'error', message: String((e as Error)?.message ?? e), retire: true } satisfies SqlReply, die); });
