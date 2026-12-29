import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { type BuildInfo, type Scope, build, isDataFile } from './build.js';
import { addCharting, chartingFiles } from './charting.js';
import { csvDir, dataHome, dbPath } from './paths.js';
import { addTennisMyLife, tennisMyLifeFiles } from './tennismylife.js';

/** The README section on getting files and building a copy. */
export const OWN_COPY = 'https://github.com/OpenTennisData/opentennisdata#run-your-own-copy';

export interface SyncOptions {
  /**
   * The files to build from: a folder, or a .tar.gz of one, in the layout of
   * Jeff Sackmann's tennis_atp and tennis_wta. This project passes on no
   * data and downloads none: whoever builds a copy gets the files themselves.
   * Not given: the files of the last sync are used again.
   */
  source?: string;
  /** Where the files came from, in words or as an address: data_coverage shows it. */
  origin?: string;
  home?: string;
  scope?: Scope;
  /**
   * A folder with season files the user downloaded from TennisMyLife. Not
   * given: the ones added before are kept. False: none.
   */
  tennismylife?: string | false;
  /** The same for files from the Match Charting Project. */
  charting?: string | false;
  log?: (line: string) => void;
}

const isUrl = (s: string) => /^https?:\/\//i.test(s);

// The tour folder a data file belongs in, from its name.
const tourOf = (name: string) => (name.startsWith('atp_') ? 'atp' : 'wta');

/**
 * Streams a .tar.gz and writes out only the tennis data CSVs, flattened into
 * <dest>/{atp,wta}/. A minimal ustar reader: 512-byte headers, PAX `path`
 * overrides, everything else skipped. No external `tar` needed, and a 700 MB
 * archive is never unpacked whole.
 */
async function extractDataFiles(body: Readable, dest: string): Promise<number> {
  let buf: Buffer = Buffer.alloc(0);
  let remaining = 0;          // body bytes left in the current entry
  let padding = 0;            // padding bytes after it
  let fd = null as number | null;
  let paxPath = null as string | null;
  let collectingPax = null as Buffer[] | null;
  let written = 0;

  const startEntry = (header: Buffer) => {
    const field = (o: number, n: number) => header.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = field(345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = null;
    remaining = size;
    padding = (512 - (size % 512)) % 512;
    if (type === 'x') { collectingPax = []; return; }
    const file = basename(name);
    if ((type === '0' || type === '\0' || type === '7') && isDataFile(file)) {
      const dir = join(dest, tourOf(file));
      mkdirSync(dir, { recursive: true });
      fd = openSync(join(dir, file), 'w');
      written++;
    }
  };

  const endEntry = () => {
    if (fd !== null) { closeSync(fd); fd = null; }
    if (collectingPax) {
      const text = Buffer.concat(collectingPax).toString('utf8');
      paxPath = text.match(/\d+ path=([^\n]*)\n/)?.[1] ?? null;
      collectingPax = null;
    }
  };

  for await (const chunk of body.pipe(createGunzip())) {
    buf = buf.length ? Buffer.concat([buf, chunk as Buffer]) : (chunk as Buffer);
    for (;;) {
      if (remaining > 0) {
        const take = Math.min(remaining, buf.length);
        if (take === 0) break;
        const part = buf.subarray(0, take);
        if (fd !== null) writeSync(fd, part);
        else if (collectingPax) collectingPax.push(Buffer.from(part));
        buf = buf.subarray(take);
        remaining -= take;
        if (remaining > 0) break;
        endEntry();
      }
      if (padding > 0) {
        const skip = Math.min(padding, buf.length);
        buf = buf.subarray(skip);
        padding -= skip;
        if (padding > 0) break;
      }
      if (buf.length < 512) break;
      const header = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (header.every(b => b === 0)) continue; // end-of-archive blocks
      startEntry(header);
      if (remaining === 0) endEntry();
    }
  }
  if (fd !== null) closeSync(fd);
  return written;
}

// Copies the tennis data CSVs found anywhere under `dir` into <dest>/{atp,wta}/.
function copyDataFiles(dir: string, dest: string): number {
  let copied = 0;
  const walk = (d: string, depth: number) => {
    if (depth > 4) return;
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const p = join(d, entry.name);
      if (entry.isDirectory()) walk(p, depth + 1);
      else if (entry.isFile() && isDataFile(entry.name)) {
        const to = join(dest, tourOf(entry.name));
        mkdirSync(to, { recursive: true });
        copyFileSync(p, join(to, entry.name));
        copied++;
      }
    }
  };
  walk(dir, 0);
  return copied;
}

export async function sync(opts: SyncOptions = {}) {
  const log = opts.log ?? (line => process.stderr.write(line + '\n'));
  const home = opts.home ?? dataHome();
  const given = opts.source || process.env['OPENTENNISDATA_SOURCE'];
  if (given && isUrl(given)) {
    throw new Error(`This tool downloads no data. Download the files from ${given} yourself, then pass their folder: sync --source <folder>. See ${OWN_COPY}`);
  }
  const reuse = !given && ['atp', 'wta'].some(t => existsSync(join(csvDir(home), t)));
  if (!given && !reuse) {
    throw new Error(`sync needs your data files: sync --source <folder>. This project passes on no data; ${OWN_COPY} says where to get files. `
      + 'The hosted server needs none of this: https://mcp.opentennisdata.com/mcp');
  }
  const source = resolve(given ?? csvDir(home));
  const incoming = join(home, 'csv.incoming');
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { recursive: true });
  const before = priorInfo(home);

  let count: number;
  let kind: 'archive' | 'directory';
  let tmlAddedAt: string | undefined;
  let chartingAddedAt: string | undefined;
  try {
    // First, so that a wrong folder is known before the long build.
    const kept = join(csvDir(home), 'tml');
    if (opts.tennismylife) {
      const names = addTennisMyLife(resolve(opts.tennismylife), join(incoming, 'tml'));
      tmlAddedAt = new Date().toISOString();
      log(`Adding TennisMyLife files: ${names.join(', ')}`);
    } else if (opts.tennismylife === undefined && tennisMyLifeFiles(kept).length) {
      const names = addTennisMyLife(kept, join(incoming, 'tml'));
      tmlAddedAt = before.tennismylife_added_at;
      log(`Keeping the TennisMyLife files added before (--no-tennismylife leaves them out): ${names.join(', ')}`);
    }
    const charts = join(csvDir(home), 'charting');
    if (opts.charting) {
      const names = addCharting(resolve(opts.charting), join(incoming, 'charting'));
      chartingAddedAt = new Date().toISOString();
      log(`Adding Match Charting Project files: ${names.join(', ')}`);
    } else if (opts.charting === undefined && chartingFiles(charts).length) {
      const names = addCharting(charts, join(incoming, 'charting'));
      chartingAddedAt = before.charting_added_at;
      log(`Keeping the Match Charting Project files added before (--no-charting leaves them out): ${names.join(', ')}`);
    }
    if (/\.(tar\.gz|tgz)$/i.test(source)) {
      kind = 'archive';
      if (!existsSync(source)) throw new Error(`No such file: ${source}`);
      log(`Reading ${source}`);
      count = await extractDataFiles(createReadStream(source), incoming);
    } else {
      kind = 'directory';
      if (!existsSync(source) || !statSync(source).isDirectory()) throw new Error(`Not a folder: ${source}`);
      log(reuse ? 'Using the files of the last sync' : `Reading ${source}`);
      count = copyDataFiles(source, incoming);
    }
    if (count === 0) {
      throw new Error(
        `No ATP/WTA data files in ${source}. Expected files named like atp_matches_2024.csv, ` +
        'atp_players.csv, wta_rankings_current.csv (Jeff Sackmann\'s tennis_atp / tennis_wta layout).',
      );
    }
    log(`Found ${count} data files.`);
    log('Building the database…');
    // Swap the new CSVs in only once they are all there.
    rmSync(csvDir(home), { recursive: true, force: true });
    mkdirSync(home, { recursive: true });
    copyTree(incoming, csvDir(home));
  } finally {
    rmSync(incoming, { recursive: true, force: true });
  }

  const info: BuildInfo = {
    // Never the path: the database may be served to others.
    source: opts.origin || (reuse && before.source) || 'files supplied by whoever built this database',
    source_kind: (reuse && before.source_kind) || kind,
    synced_at: (reuse && before.synced_at) || new Date().toISOString(),
    tennismylife_added_at: tmlAddedAt,
    charting_added_at: chartingAddedAt,
  };
  writeFileSync(join(home, 'source.json'), JSON.stringify(info, null, 2));
  const meta = await build(csvDir(home), dbPath(home), { ...info, scope: opts.scope }, log);
  log(`Database ready: ${dbPath(home)}`);
  log('Keep it to yourself: the data\'s owners set the terms, and this project passes on no data.');
  return meta;
}

/** Rebuilds the database from the CSVs already synced. */
export async function rebuild(opts: { home?: string; scope?: Scope; log?: (line: string) => void } = {}) {
  const log = opts.log ?? (line => process.stderr.write(line + '\n'));
  const home = opts.home ?? dataHome();
  const prior = priorInfo(home);
  return build(csvDir(home), dbPath(home), {
    source: prior.source ?? 'files supplied by whoever built this database',
    source_kind: prior.source_kind ?? 'directory',
    synced_at: prior.synced_at ?? new Date().toISOString(),
    tennismylife_added_at: prior.tennismylife_added_at,
    charting_added_at: prior.charting_added_at,
    scope: opts.scope,
  }, log);
}

// The record of where the synced CSVs came from (written by sync).
function priorInfo(home: string): Partial<BuildInfo> {
  try { return JSON.parse(readFileSync(join(home, 'source.json'), 'utf8')) as Partial<BuildInfo>; } catch { return {}; }
}

function copyTree(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const a = join(from, entry.name), b = join(to, entry.name);
    if (entry.isDirectory()) copyTree(a, b);
    else copyFileSync(a, b);
  }
}
