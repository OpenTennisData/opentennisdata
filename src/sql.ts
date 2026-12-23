import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { fileURLToPath } from 'node:url';

// run_sql takes SQL from anyone, and a read-only query can still ask for more
// memory or time than the machine has, partly in places DuckDB's own limits do
// not reach (constant work is done while a query is prepared, and the answer is
// built outside its memory cap). So each query runs in a separate process
// (sql-worker.ts) that is killed when it goes over a limit. The server and its
// other tools carry on, and the next query starts a new process.

export class QueryError extends Error {}

/** run_sql has too many queries running or waiting; the caller should retry shortly. */
export class BusyError extends QueryError {}

export interface SqlLimits {
  maxRows: number;
  /** For the whole query: parsing, preparing, running and reading the rows. */
  timeoutMs: number;
  /** For the whole process, not only DuckDB. */
  memoryMb: number;
  /** The rows' size as JSON. */
  maxBytes: number;
}

export interface SqlAnswer {
  columns: string[];
  rows: Record<string, unknown>[];
  /** Why rows are missing, if any are: the row cap or the size cap. */
  cut: 'rows' | 'size' | null;
}

export type SqlJob = Pick<SqlLimits, 'maxRows' | 'maxBytes'> & { sql: string };
/** `retire`: the process has grown too big to keep. */
export type SqlResult =
  | { kind: 'answer'; answer: SqlAnswer; retire: boolean }
  | { kind: 'error'; message: string; retire: boolean };
export type SqlReply = { kind: 'ready' } | SqlResult;

const WORKER = fileURLToPath(new URL('./sql-worker.js', import.meta.url));
const START_MS = 20_000;
/** An unused process goes away after this long and gives its memory back. */
const IDLE_MS = 60_000;

/** The process that runs run_sql's queries for one database file, one query at a time. */
export class SqlProcess {
  private child: ChildProcess | null = null;
  private memoryMb = 0;
  private idle: NodeJS.Timeout | undefined;
  /** Settles once the last process that was stopped is gone. */
  private ending: Promise<void> = Promise.resolve();

  constructor(private readonly dbFile: string) {}

  /** The running process's id, if there is one. */
  get pid() { return this.child?.pid; }

  /** Callers must not overlap: TennisDb queues them. */
  async query(sql: string, limits: SqlLimits): Promise<SqlAnswer> {
    clearTimeout(this.idle);
    if (this.child && this.memoryMb !== limits.memoryMb) await this.stop();
    const child = this.child ?? await this.start(limits.memoryMb);
    const job: SqlJob = { sql, maxRows: limits.maxRows, maxBytes: limits.maxBytes };
    const reply = await ask(child, job, limits.timeoutMs);
    if (reply === 'timeout') throw new QueryError(`Query took longer than ${limits.timeoutMs / 1000}s and was stopped.`);
    if (reply === 'died') {
      throw new QueryError('The query needed too much memory and was stopped. Make it smaller: filter first, aggregate, or select fewer columns.');
    }
    if (reply.retire) await this.stop();
    else this.idle = setTimeout(() => void this.stop(), IDLE_MS).unref();
    if (reply.kind === 'error') throw new QueryError(reply.message);
    return reply.answer;
  }

  /** Ends the process; settles once it is gone. */
  stop(): Promise<void> {
    clearTimeout(this.idle);
    const child = this.child;
    if (child) {
      this.child = null;
      child.ref(); // wait for it, even with nothing else going on
      this.ending = new Promise(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
    }
    return this.ending;
  }

  private async start(memoryMb: number): Promise<ChildProcess> {
    await this.ending; // so that the memory of two processes never adds up
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${Math.round(memoryMb / 4)}`, WORKER, this.dbFile, String(memoryMb)],
      // Only what the process needs: none of the server's other settings.
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', env: pick(['PATH', 'SystemRoot', 'TZ', 'OPENTENNISDATA_DB_THREADS']), windowsHide: true },
    );
    this.child = child;
    this.memoryMb = memoryMb;
    child.once('exit', () => { if (this.child === child) this.child = null; });
    yieldTo(child);
    // The server's own work decides when it ends, not an idle SQL process.
    child.unref();
    child.channel?.unref();
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        child.off('exit', onExit);
        child.off('message', onMessage);
      };
      const failed = (why: string) => {
        settle();
        if (this.child === child) this.child = null;
        child.kill('SIGKILL');
        reject(new QueryError(`run_sql could not start (${why}). Answer with the other tools.`));
      };
      const onExit = () => failed('its process ended');
      const onMessage = (m: SqlReply) => {
        if (m.kind !== 'ready') return failed(m.kind === 'error' ? m.message : 'unexpected reply');
        settle();
        resolve(child);
      };
      const timer = setTimeout(() => failed('it took too long'), START_MS);
      child.on('error', e => failed(e.message));
      child.on('exit', onExit);
      child.on('message', onMessage);
    });
  }
}

/** Sends one query. Over the time limit the process is killed: that also stops work DuckDB cannot interrupt. */
function ask(child: ChildProcess, job: SqlJob, timeoutMs: number): Promise<SqlResult | 'timeout' | 'died'> {
  return new Promise(resolve => {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    const done = (r: SqlResult | 'timeout' | 'died') => {
      clearTimeout(timer);
      child.off('message', done);
      child.off('exit', onExit);
      child.unref();
      resolve(r);
    };
    const onExit = () => done(timedOut ? 'timeout' : 'died');
    child.ref();
    child.on('message', done);
    child.on('exit', onExit);
    child.send(job, () => { /* a failed send means the process is gone: 'exit' reports it */ });
  });
}

/** The server comes first: SQL gets the processor time it leaves, and on Linux is the process to end if memory runs out. */
function yieldTo(child: ChildProcess) {
  if (!child.pid) return;
  try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here */ }
  if (process.platform === 'linux') {
    try { writeFileSync(`/proc/${child.pid}/oom_score_adj`, '1000'); } catch { /* not allowed here */ }
  }
}

const pick = (names: string[]) =>
  Object.fromEntries(names.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
