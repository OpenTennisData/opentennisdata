#!/usr/bin/env node
import { parseArgs } from 'node:util';
import type { Scope } from './build.js';
import { CHARTING_FILES, CHARTING_PAGE } from './charting.js';
import { dataHome, dbPath } from './paths.js';
import { OWN_COPY, rebuild, sync } from './sync.js';
import { TENNISMYLIFE_FROM, TENNISMYLIFE_PAGE } from './tennismylife.js';

const HELP = `opentennisdata: ATP and WTA match data for AI agents, over MCP.

The hosted server has the data and needs nothing installed:
  https://mcp.opentennisdata.com/mcp
This package runs the same server on your own machine, with your own data files. It
holds no data and downloads none.

Usage
  opentennisdata                     run the MCP server over stdio (what MCP clients launch)
  opentennisdata serve [--http] [--port 3030] [--host 127.0.0.1]
                                     run the MCP server over stdio, or Streamable HTTP at /mcp
  opentennisdata sync --source <folder|file.tar.gz> [--origin <text>] [--scope tour|all]
                      [--tennismylife <folder> | --no-tennismylife]
                      [--charting <folder> | --no-charting]
                                     build the database from data files you have; later syncs
                                     use the same files unless --source is given again
  opentennisdata rebuild [--scope tour|all]
                                     rebuild the database from the CSVs already synced
  opentennisdata info                show where the data is and what it covers
  opentennisdata coverage-report [--out <file.md>]
                                     write the measured coverage tables (markdown) that the
                                     data-integrity-guardrails skill quotes

Scope: 'tour' (default, version 1) is tour-level singles main draws: Grand Slams,
Masters / 1000s, other tour events, the finals, Olympics and team events.
'all' adds Challengers, ITF / Futures and the amateur era (larger, less tested).

Data lives in ${dataHome()} (set OPENTENNISDATA_HOME to move it).

Data files: CSVs in the layout of Jeff Sackmann's tennis_atp and tennis_wta, which you get
yourself (--source, or OPENTENNISDATA_SOURCE). --origin says where they came from, for
data_coverage to show. Where to look: ${OWN_COPY}

Later matches: the copies of those files that are still online end with the 2026 French
Open. To add what came after, download the season files (${TENNISMYLIFE_FROM}.csv, ${TENNISMYLIFE_FROM}_wta.csv) yourself from TennisMyLife,
  ${TENNISMYLIFE_PAGE}
and pass the folder they are in: sync --tennismylife <folder>. Later syncs keep them;
--no-tennismylife leaves them out.

How players play (the playing_style tool) comes from the Match Charting Project. Download
its files yourself from
  ${CHARTING_PAGE}
and pass the folder they are in: sync --charting <folder>. It reads these:
  ${CHARTING_FILES.slice(0, 4).join(', ')}
and the same four with charting-w- for the women. --no-charting leaves them out.

The Tennis Abstract data, the Match Charting Project included, is CC BY-NC-SA 4.0
(Jeff Sackmann): credit required, non-commercial use only. TennisMyLife's files come under the terms on its
page (personal, educational and non-commercial research use): credit it, and do not
pass on its files or a database built with them.
`;

const [cmd = 'serve', ...rest] = process.argv.slice(2);

function scopeOf(v: string | undefined): Scope | undefined {
  if (v === undefined) return undefined;
  if (v === 'tour' || v === 'all') return v;
  throw new Error(`--scope is 'tour' or 'all', not '${v}'`);
}

async function main() {
  switch (cmd) {
    case 'sync': {
      const { values } = parseArgs({
        args: rest,
        options: {
          source: { type: 'string' }, origin: { type: 'string' }, scope: { type: 'string' },
          tennismylife: { type: 'string' }, 'no-tennismylife': { type: 'boolean' },
          charting: { type: 'string' }, 'no-charting': { type: 'boolean' },
        },
      });
      if (values.tennismylife !== undefined && values['no-tennismylife']) throw new Error('--tennismylife and --no-tennismylife do not go together');
      if (values.charting !== undefined && values['no-charting']) throw new Error('--charting and --no-charting do not go together');
      if (values.charting === '') throw new Error('--charting needs the folder the files are in');
      if (values.tennismylife === '') throw new Error('--tennismylife needs the folder the files are in');
      await sync({
        source: values.source, origin: values.origin, scope: scopeOf(values.scope),
        tennismylife: values['no-tennismylife'] ? false : values.tennismylife,
        charting: values['no-charting'] ? false : values.charting,
        log: line => process.stdout.write(line + '\n'),
      });
      break;
    }
    case 'rebuild': {
      const { values } = parseArgs({ args: rest, options: { scope: { type: 'string' } } });
      await rebuild({ scope: scopeOf(values.scope), log: line => process.stdout.write(line + '\n') });
      break;
    }
    case 'coverage-report': {
      const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } });
      const { TennisDb } = await import('./db.js');
      const { coverageReport } = await import('./report.js');
      const db = await TennisDb.open();
      const md = await coverageReport(db);
      db.close();
      if (values.out) {
        const { writeFileSync } = await import('node:fs');
        writeFileSync(values.out, md);
        process.stdout.write(`Wrote ${values.out}\n`);
      } else {
        process.stdout.write(md);
      }
      break;
    }
    case 'info': {
      const { TennisDb } = await import('./db.js');
      const db = await TennisDb.open();
      const rows = await db.all<{ key: string; value: string }>('SELECT key, value FROM dataset_info ORDER BY key');
      process.stdout.write(`Database: ${dbPath()}\n`);
      for (const r of rows) process.stdout.write(`  ${r.key.padEnd(28)} ${r.value}\n`);
      db.close();
      break;
    }
    case 'serve': {
      const { values } = parseArgs({
        args: rest,
        options: { http: { type: 'boolean' }, port: { type: 'string' }, host: { type: 'string' } },
      });
      if (values.http) {
        const { serveHttp } = await import('./http.js');
        await serveHttp({ port: Number(values.port ?? process.env['PORT'] ?? 3030), host: values.host ?? '127.0.0.1' });
      } else {
        const { serveStdio } = await import('./stdio.js');
        await serveStdio();
      }
      break;
    }
    case 'help': case '--help': case '-h':
      process.stdout.write(HELP);
      break;
    default:
      process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch(e => {
  process.stderr.write(`opentennisdata: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
