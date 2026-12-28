// The TennisMyLife import, on two small made-up sources: every name, id and
// score here is invented. What must hold: the base is never changed, only
// later events are added, players are matched on who they are and not on the
// id alone, and nothing is downloaded, from TennisMyLife or anyone else: the
// user supplies the files.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { build } from '../dist/build.js';
import { ATTRIBUTION, ATTRIBUTION_WITH_TML, creditLine } from '../dist/notes.js';
import { sync } from '../dist/sync.js';

const STATS = ['ace', 'df', 'svpt', '1stIn', '1stWon', '2ndWon', 'SvGms', 'bpSaved', 'bpFaced'];
const COLS = ['tourney_id', 'tourney_name', 'surface', 'draw_size', 'tourney_level', 'tourney_date', 'match_num',
  ...['winner', 'loser'].flatMap(s => ['id', 'seed', 'entry', 'name', 'hand', 'ht', 'ioc', 'age'].map(c => `${s}_${c}`)),
  'score', 'best_of', 'round', 'minutes', ...['w', 'l'].flatMap(s => STATS.map(c => `${s}_${c}`)),
  'winner_rank', 'winner_rank_points', 'loser_rank', 'loser_rank_points'];
const csv = (cols, rows) => [cols.join(','), ...rows.map(r => cols.map(c => r[c] ?? '').join(','))].join('\n') + '\n';

const age = (dob, date) => {
  const day = s => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 864e5;
  return ((day(date) - day(dob)) / 365.25).toFixed(3);
};
// A served 10 games and B 9 in a 6-4 6-3 match.
const stats = (w = 10, l = 9) => ({
  w_ace: 5, w_df: 1, w_svpt: 60, w_1stIn: 40, w_1stWon: 30, w_2ndWon: 12, w_SvGms: w, w_bpSaved: 2, w_bpFaced: 3,
  l_ace: 2, l_df: 3, l_svpt: 62, l_1stIn: 38, l_1stWon: 25, l_2ndWon: 10, l_SvGms: l, l_bpSaved: 4, l_bpFaced: 7,
});
const match = (event, p, q, o = {}) => ({
  ...event, match_num: 1, best_of: 3, round: 'F', score: '6-4 6-3', draw_size: 32, surface: 'Clay',
  ...Object.fromEntries([['winner', p], ['loser', q]].flatMap(([s, x]) => [
    [`${s}_id`, x.id], [`${s}_name`, x.name], [`${s}_ioc`, x.ioc], [`${s}_hand`, 'R'], [`${s}_age`, age(x.dob, o.tourney_date ?? event.tourney_date)],
  ])), ...o,
});

const P = {
  alfa: { id: 101, name: 'Adam Alfa', ioc: 'AAA', dob: '20000105' },
  bravo: { id: 102, name: 'Ben Bravo-Bell', ioc: 'BBB', dob: '19990310' },
  // Two records of one player: only the first has matches.
  carl: { id: 103, name: 'Carl Charlie', ioc: 'CCC', dob: '19980715' },
  twin: { id: 104, name: 'Carl Charlie', ioc: 'CCC', dob: '19980715' },
  // The same name, twenty years older.
  elder: { id: 105, name: 'Adam Alfa', ioc: 'AAA', dob: '19790105' },
  dora: { id: 201, name: 'Dora Delta', ioc: 'DDD', dob: '20010909' },
  ella: { id: 202, name: 'Ella Echo', ioc: 'EEE', dob: '20020202' },
};
// The same people as TennisMyLife lists them, and one the base does not have.
const T = {
  alfa: { ...P.alfa, id: 'a0a1' }, bravo: { ...P.bravo, id: 'B0B2', name: 'Ben Bravo Bell' }, carl: { ...P.carl, id: 'C0C3' },
  new: { id: 'N0N9', name: 'Nils November', ioc: 'NNN', dob: '20060606' },
  dora: { ...P.dora },
  // Her id is someone else's in the base.
  fay: { id: 202, name: 'Fay Foxtrot', ioc: 'FFF', dob: '20050505' },
  ella: { ...P.ella, id: 999 },
};
const E = {
  spring: { tourney_id: '2026-0300', tourney_name: 'Springfield Masters', tourney_level: 'M', tourney_date: '20260504' },
  last: { tourney_id: '2026-0301', tourney_name: 'Lakeside', tourney_level: 'A', tourney_date: '20260525' },
  wspring: { tourney_id: '2026-700', tourney_name: 'Rivertown', tourney_level: 'P', tourney_date: '20260525' },
};

let dir;
const paths = {};
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'otd-tml-'));
  const root = join(dir, 'csv');
  for (const d of ['atp', 'wta', 'tml']) mkdirSync(join(root, d), { recursive: true });
  const people = list => csv(['player_id', 'name_first', 'name_last', 'hand', 'dob', 'ioc', 'height', 'wikidata_id'],
    list.map(p => ({ player_id: p.id, name_first: p.name.split(' ')[0], name_last: p.name.split(' ').slice(1).join(' '), hand: 'R', dob: p.dob, ioc: p.ioc })));
  writeFileSync(join(root, 'atp/atp_players.csv'), people([P.twin, P.alfa, P.bravo, P.carl, P.elder]));
  writeFileSync(join(root, 'wta/wta_players.csv'), people([P.dora, P.ella]));
  const lists = csv(['ranking_date', 'rank', 'player', 'points'], [
    { ranking_date: '20260601', rank: 7, player: 101, points: 700 }, { ranking_date: '20260601', rank: 8, player: 102, points: 600 },
    { ranking_date: '20260608', rank: 5, player: 101, points: 900 },
  ]);
  writeFileSync(join(root, 'atp/atp_rankings_current.csv'), lists);
  writeFileSync(join(root, 'atp/atp_matches_2026.csv'), csv(COLS, [
    match(E.spring, P.alfa, P.bravo, { minutes: 90, ...stats(), w_ace: 9, winner_rank: 11, loser_rank: 12 }),
    match(E.last, P.carl, P.alfa),
  ]));
  writeFileSync(join(root, 'wta/wta_matches_2026.csv'), csv(COLS, [match(E.wspring, P.dora, P.ella, { minutes: 80 })]));

  writeFileSync(join(root, 'tml/2026.csv'), csv(COLS, [
    // Known to the base: another score and other aces must not win; missing stats are filled in.
    match(E.spring, T.alfa, T.bravo, { tourney_date: '20260510', score: '6-4 7-5', minutes: 99, ...stats(), winner_rank: 1 }),
    // Dated by its final, with its code written another way: still the base's event, not a new one.
    match({ ...E.last, tourney_id: '2026-301' }, T.carl, T.alfa, { tourney_date: '20260531', match_num: 31, minutes: 77, ...stats() }),
    // In the base's time, but not in the base: left out.
    match({ tourney_id: '2026-0302', tourney_name: 'Early', tourney_level: '250', tourney_date: '20260511' }, T.alfa, T.new),
    // Later: added. The dates are match dates, the event starts with the first.
    match({ tourney_id: '2026-300', tourney_name: 'Springfield', tourney_level: '1000', tourney_date: '20260608' }, T.alfa, T.new, { round: 'SF', ...stats(), winner_rank: 99, loser_rank: 98 }),
    match({ tourney_id: '2026-300', tourney_name: 'Springfield', tourney_level: '1000', tourney_date: '20260614' }, T.alfa, T.bravo, { match_num: 2, ...stats(6, 5), winner_seed: '5.0', winner_entry: 'Wc', winner_rank: 99, loser_rank: 98 }),
    match({ tourney_id: '2026-9210', tourney_name: 'Laver Cup', tourney_level: 'A', tourney_date: '20260925' }, T.bravo, T.alfa, { score: '6-4 3-6 10-7', round: 'RR' }),
    // An unknown level is not guessed at.
    match({ tourney_id: '2026-555', tourney_name: 'Odd', tourney_level: 'Z', tourney_date: '20260701' }, T.bravo, T.alfa),
  ]));
  writeFileSync(join(root, 'tml/2026_wta.csv'), csv(COLS, [
    match({ tourney_id: '2026-701', tourney_name: 'Harbour', tourney_level: '500', tourney_date: '20260615' }, T.fay, T.dora, { round: 'SF' }),
    match({ tourney_id: '2026-701', tourney_name: 'Harbour', tourney_level: '500', tourney_date: '20260615' }, T.fay, T.ella, { match_num: 2 }),
  ]));

  const info = { source: 'test', source_kind: 'directory', synced_at: '2026-12-23T00:00:00Z' };
  paths.root = root;
  paths.with = join(dir, 'with.duckdb');
  await build(root, paths.with, { ...info, tennismylife_added_at: '2026-12-23T00:00:00Z' });
  rmSync(join(dir, 'base'), { recursive: true, force: true });
  mkdirSync(join(dir, 'base'));
  for (const f of ['atp/atp_players', 'atp/atp_rankings_current', 'atp/atp_matches_2026', 'wta/wta_players', 'wta/wta_matches_2026']) {
    mkdirSync(join(dir, 'base', f.split('/')[0]), { recursive: true });
    writeFileSync(join(dir, 'base', `${f}.csv`), readFileSync(join(root, `${f}.csv`)));
  }
  paths.without = join(dir, 'without.duckdb');
  await build(join(dir, 'base'), paths.without, info);
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function query(path, sql) {
  const db = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' });
  const c = await db.connect();
  try { return (await c.runAndReadAll(sql)).getRowObjectsJson(); } finally { c.closeSync(); db.closeSync(); }
}
const meta = async path => Object.fromEntries((await query(path, 'SELECT key, value FROM dataset_info')).map(r => [r.key, r.value]));

test('only events after the base ends are added, with the base\'s levels and names', async () => {
  const rows = await query(paths.with, `SELECT match_id, tourney_name, category, level, tourney_date::VARCHAR AS d, winner_id, loser_id, round
    FROM matches WHERE source = 'tennismylife' ORDER BY tourney_date, round_order`);
  assert.deepEqual(rows.map(r => [r.tourney_name, r.category, r.level, r.d, r.round, r.winner_id, r.loser_id]), [
    ['Springfield Masters', 'masters', 'M', '2026-06-08', 'SF', 'atp:101', 'atp:tml-n0n9'],
    ['Springfield Masters', 'masters', 'M', '2026-06-08', 'F', 'atp:101', 'atp:102'],
    ['Harbour', 'tour', 'P', '2026-06-15', 'SF', 'wta:tml-202', 'wta:201'],
    ['Harbour', 'tour', 'P', '2026-06-15', 'F', 'wta:tml-202', 'wta:202'],
    ['Laver Cup', 'team', 'A', '2026-09-25', 'RR', 'atp:102', 'atp:101'],
  ]);
});

test('no value of the base changes; only what it lacks is filled in', async () => {
  const cols = 'match_id, source, score, minutes, w_ace, winner_rank, stats_source, "w_SvGms"';
  const [spring, last] = await query(paths.with, `SELECT ${cols} FROM matches WHERE tour = 'atp' AND source = 'tennis_abstract' ORDER BY tourney_date`);
  assert.deepEqual([spring.score, spring.minutes, spring.w_ace, spring.winner_rank, spring.stats_source], ['6-4 6-3', 90, 9, 11, 'tennis_abstract']);
  assert.deepEqual([last.score, last.minutes, last.w_ace, last.stats_source], ['6-4 6-3', 77, 5, 'tennismylife']);
  const same = 'match_id, winner_id, loser_id, score, round, winner_rank, tournament_id, event_id, tourney_date::VARCHAR AS d';
  const before = await query(paths.without, `SELECT ${same} FROM matches ORDER BY match_id`);
  assert.deepEqual(await query(paths.with, `SELECT ${same} FROM matches WHERE source = 'tennis_abstract' ORDER BY match_id`), before);
});

test('players: name and birth date decide, never the id alone', async () => {
  const names = Object.fromEntries((await query(paths.with, 'SELECT player_id, name, country, source_id, matches FROM players')).map(r => [r.player_id, r]));
  assert.equal(names['atp:103'].matches, '1', 'of two records of one player, the one with matches');
  assert.equal(names['atp:104'].matches, '0');
  assert.equal(names['atp:105'].matches, '0', 'the namesake twenty years older gets nothing');
  assert.equal(names['wta:tml-202'].name, 'Fay Foxtrot', 'an id that is someone else in the base makes a new player');
  assert.equal(names['wta:202'].matches, '2');
  assert.deepEqual([names['atp:tml-n0n9'].name, names['atp:tml-n0n9'].country, names['atp:tml-n0n9'].source_id], ['Nils November', 'NNN', null]);
});

test('what cannot be right is left empty: service games that do not fit the score', async () => {
  const [sf, f] = await query(paths.with, `SELECT "w_SvGms" AS g, has_stats, has_game_stats, winner_seed, winner_entry FROM matches WHERE tournament_id = 'atp:2026-300' ORDER BY round_order`);
  assert.deepEqual([sf.g, sf.has_game_stats], [10, true]);
  assert.deepEqual([f.g, f.has_stats, f.has_game_stats], [null, true, false]);
  assert.deepEqual([f.winner_seed, f.winner_entry], ['5', 'WC']);
});

test('ranks come from the base\'s list of that week where it has one', async () => {
  const [f] = await query(paths.with, `SELECT winner_rank, winner_rank_points, loser_rank FROM matches WHERE tournament_id = 'atp:2026-300' AND round = 'F'`);
  assert.deepEqual([f.winner_rank, f.winner_rank_points], [5, 900]);
  assert.equal(f.loser_rank, 98, 'not on that list: the file\'s rank stays');
});

test('a match tiebreak written without brackets is one, not a set', async () => {
  const [m] = await query(paths.with, `SELECT score, w_games, l_games, deciding_set FROM matches WHERE tournament_id = 'atp:2026-9210'`);
  assert.deepEqual([m.score, m.w_games, m.l_games, m.deciding_set], ['6-4 3-6 [10-7]', '10', '10', true]);
});

test('the database says whose data it holds, and the credit follows', async () => {
  const [a, b] = [await meta(paths.with), await meta(paths.without)];
  const tml = JSON.parse(a.tennismylife);
  assert.deepEqual(tml.matches, { atp: 3, wta: 2 });
  assert.deepEqual([tml.stats_filled, tml.new_players, tml.service_games_dropped], [1, 2, 1]);
  assert.match(a.attribution, /Jeff Sackmann.*TennisMyLife/);
  assert.match(a.license, /not to be passed on/);
  assert.equal(creditLine(a), ATTRIBUTION_WITH_TML);
  assert.equal(b.tennismylife, undefined);
  assert.equal(creditLine(b), ATTRIBUTION);
  assert.notEqual(a.inputs_sha256, b.inputs_sha256);
});

test('sync downloads nothing from TennisMyLife: it takes the folder it is given, and keeps it', async () => {
  const home = join(dir, 'home'), folder = join(dir, 'downloads');
  mkdirSync(folder);
  for (const f of ['2026.csv', '2026_wta.csv']) writeFileSync(join(folder, f), readFileSync(join(paths.root, 'tml', f)));
  // What else a downloads folder holds is not touched.
  writeFileSync(join(folder, '2025.csv'), 'an older season');
  writeFileSync(join(folder, 'notes.txt'), 'mine');
  const run = async opts => {
    const log = [], real = globalThis.fetch;
    globalThis.fetch = url => { throw new Error(`unexpected request: ${url}`); };
    try { await sync({ source: join(dir, 'base'), home, log: l => log.push(l), ...opts }); } finally { globalThis.fetch = real; }
    const m = await meta(join(home, 'tennis.duckdb'));
    return { log: log.join('\n'), tml: m.tennismylife ? JSON.parse(m.tennismylife) : null };
  };
  assert.equal((await run({})).tml, null, 'none unless asked for');
  const added = await run({ tennismylife: folder });
  assert.deepEqual(added.tml.matches, { atp: 3, wta: 2 });
  assert.match(added.log, /Adding TennisMyLife files: 2026\.csv, 2026_wta\.csv$/m);
  const kept = await run({});
  assert.deepEqual([kept.tml.matches, kept.tml.added_at], [added.tml.matches, added.tml.added_at], 'a later sync keeps them, and their date');
  assert.match(kept.log, /Keeping the TennisMyLife files added before/);
  assert.equal((await run({ tennismylife: false })).tml, null);
  assert.equal((await run({})).tml, null, 'left out once, they stay out');
});

test('a wrong folder or file stops the sync before anything changes', async () => {
  const home = join(dir, 'home2'), folder = join(dir, 'wrong');
  await sync({ source: join(dir, 'base'), home, tennismylife: join(paths.root, 'tml'), log: () => {} });
  const before = readFileSync(join(home, 'tennis.duckdb'));
  const refused = (path, why) => assert.rejects(sync({ source: join(dir, 'base'), home, tennismylife: path, log: () => {} }), why);
  await refused(join(dir, 'nowhere'), /Not a folder/);
  mkdirSync(folder);
  writeFileSync(join(folder, '2025.csv'), 'an older season');
  await refused(folder, /No TennisMyLife season files.*Expected 2026\.csv and 2026_wta\.csv.*stats\.tennismylife\.org\/tennis-match-database/);
  writeFileSync(join(folder, '2026.csv'), readFileSync(join(paths.root, 'tml/2026.csv')));
  writeFileSync(join(folder, '2026_wta.csv'), '<!doctype html><title>Down for maintenance</title>');
  await refused(folder, /2026_wta\.csv is not a TennisMyLife match file/);
  assert.ok(before.equals(readFileSync(join(home, 'tennis.duckdb'))));
  assert.equal(existsSync(join(home, 'csv/tml/2026_wta.csv')), true);
});

test('sync downloads no data at all: without files, or with an address, it says what to do', async () => {
  const home = join(dir, 'home3'), real = globalThis.fetch;
  const run = opts => sync({ home, log: () => {}, ...opts });
  globalThis.fetch = url => { throw new Error(`unexpected request: ${url}`); };
  try {
    await assert.rejects(run({}), /needs your data files.*passes on no data.*mcp\.opentennisdata\.com/s);
    await assert.rejects(run({ source: 'https://example.com/tennis.tar.gz' }), /downloads no data/);
    assert.equal(existsSync(home), false, 'nothing written');
    await run({ source: join(dir, 'base') });
    const first = await meta(join(home, 'tennis.duckdb'));
    assert.ok(!first.source.includes(dir), 'the database does not say where on the disk the files were');
    const packed = join(dir, 'base.tar.gz');
    execFileSync('tar', ['-czf', packed, '-C', dir, 'base']);
    await run({ source: packed });
    assert.equal((await meta(join(home, 'tennis.duckdb'))).inputs_sha256, first.inputs_sha256, 'a .tar.gz gives the same as the folder');
    await run({ source: join(dir, 'base'), origin: 'My own notes' });
    await run({});
    const again = await meta(join(home, 'tennis.duckdb'));
    assert.deepEqual([again.source, again.inputs_sha256], ['My own notes', first.inputs_sha256], 'without --source, the last files again');
  } finally { globalThis.fetch = real; }
});

test('the package has no address to download data from', () => {
  const src = new URL('../src/', import.meta.url);
  for (const f of readdirSync(src)) {
    const code = readFileSync(new URL(f, src), 'utf8');
    assert.doesNotMatch(code, /tennismylife\.org\/(data|api)|sackmann-archive|raw\.githubusercontent|releases\/download/i, f);
    assert.doesNotMatch(code, /\bfetch\(|https?\.(get|request)\(/, f);
  }
});
