import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Where synced data lives. Nothing here is ever committed or bundled: the
// tennis data is CC BY-NC-SA 4.0 and each user syncs their own copy.
//
//   <home>/csv/atp/*.csv   the source CSVs, as found in the source
//   <home>/csv/wta/*.csv
//   <home>/tennis.duckdb   the database the server reads (built from csv/)
export function dataHome(): string {
  const env = process.env['OPENTENNISDATA_HOME'];
  return env ? resolve(env) : join(homedir(), '.opentennisdata');
}

export const csvDir = (home = dataHome()) => join(home, 'csv');
export const dbPath = (home = dataHome()) => join(home, 'tennis.duckdb');
