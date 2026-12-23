import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { type BuildInfo, type Scope, build, isDataFile } from './build.js';
import { csvDir, dataHome, dbPath } from './paths.js';
import { addTennisMyLife, tennisMyLifeFiles } from './tennismylife.js';

/**
 * The default source: an archive mirror of Jeff Sackmann's tennis_atp and
 * tennis_wta repositories, taken in June 2026. The original repositories
 * (github.com/JeffSackmann/tennis_atp, …/tennis_wta) went offline in
 * September 2026. Any folder or archive in the same layout works as a
 * source: pass --source, or set OPENTENNISDATA_SOURCE.
 */
export const DEFAULT_SOURCE = 'https://github.com/Aneeshers/tennis-sackmann-archive';

/** The README section on matches after the archive ends. */
export const LATER_MATCHES = 'https://github.com/OpenTennisData/opentennisdata#later-matches';

export interface SyncOptions {
  source?: string;
  home?: string;
  scope?: Scope;
  /**
   * A folder with season files the user downloaded from TennisMyLife. Not
   * given: the ones added before are kept. False: none.
   */
  tennismylife?: string | false;
  log?: (line: string) => void;
}

const isUrl = (s: string) => /^https?:\/\//i.test(s);

// A GitHub repository URL -> its tarball. Other URLs are taken as a .tar.gz.
function archiveUrl(source: string): string {
  const gh = source.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?\/?(?:tree\/([^#?]+))?$/i);
  if (gh) return `https://github.com/${gh[1]}/${gh[2]}/archive/${gh[3] ?? 'HEAD'}.tar.gz`;
  return source;
}

// The tour folder a data file belongs in, from its name.
const tourOf = (name: string) => (name.startsWith('atp_') ? 'atp' : 'wta');

/**
 * Streams a .tar.gz and writes out only the tennis data CSVs, flattened into
 * <dest>/{atp,wta}/. A minimal ustar reader: 512-byte headers, PAX `path`
 * overrides, everything else skipped. No external `tar` needed, and a 700 MB
 * archive never lands on disk whole.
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
  const source = opts.source || process.env['OPENTENNISDATA_SOURCE'] || DEFAULT_SOURCE;
  const incoming = join(home, 'csv.incoming');
  rmSync(incoming, { recursive: true, force: true });
  mkdirSync(incoming, { recursive: true });
  const before = priorInfo(home);

  let count: number;
  let kind: 'archive' | 'directory';
  let tmlAddedAt: string | undefined;
  try {
    // First, so that a wrong folder is known before the long download.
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
    if (isUrl(source)) {
      kind = 'archive';
      const url = archiveUrl(source);
      log(`Downloading ${url}`);
      const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'opentennisdata' } });
      if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
      count = await extractDataFiles(Readable.fromWeb(res.body as never), incoming);
    } else if (/\.(tar\.gz|tgz)$/i.test(source)) {
      kind = 'archive';
      const file = resolve(source);
      log(`Reading ${file}`);
      count = await extractDataFiles(createReadStream(file), incoming);
    } else {
      kind = 'directory';
      const dir = resolve(source);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Not a folder: ${dir}`);
      log(`Reading ${dir}`);
      count = copyDataFiles(dir, incoming);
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

  const info: BuildInfo = { source, source_kind: kind, synced_at: new Date().toISOString(), tennismylife_added_at: tmlAddedAt };
  writeFileSync(join(home, 'source.json'), JSON.stringify(info, null, 2));
  const meta = await build(csvDir(home), dbPath(home), { ...info, scope: opts.scope }, log);
  log(`Database ready: ${dbPath(home)}`);
  if (source === DEFAULT_SOURCE && !tennisMyLifeFiles(join(csvDir(home), 'tml')).length) {
    log(`Its matches end with the 2026 French Open. To add later ones: ${LATER_MATCHES}`);
  }
  return meta;
}

/** Rebuilds the database from the CSVs already synced, without downloading. */
export async function rebuild(opts: { home?: string; scope?: Scope; log?: (line: string) => void } = {}) {
  const log = opts.log ?? (line => process.stderr.write(line + '\n'));
  const home = opts.home ?? dataHome();
  const prior = priorInfo(home);
  return build(csvDir(home), dbPath(home), {
    source: prior.source ?? csvDir(home),
    source_kind: prior.source_kind ?? 'directory',
    synced_at: prior.synced_at ?? new Date().toISOString(),
    tennismylife_added_at: prior.tennismylife_added_at,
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
