// The Match Charting Project import, the rule for impossible serve statistics
// and the playing_style tool, on small made-up sources: every name, id and
// count here is invented. What must hold: a chart goes to the match it shows
// or nowhere, half a chart is no chart, a player is measured against the
// others' matches and not their own, and nothing is downloaded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CHARTING_FILES } from '../dist/charting.js';
import { createServer } from '../dist/server.js';
import { judgeTrait } from '../dist/style.js';
import { sync } from '../dist/sync.js';

const STATS = ['ace', 'df', 'svpt', '1stIn', '1stWon', '2ndWon', 'SvGms', 'bpSaved', 'bpFaced'];
const COLS = ['tourney_id', 'tourney_name', 'surface', 'draw_size', 'tourney_level', 'tourney_date', 'match_num',
  ...['winner', 'loser'].flatMap(s => ['id', 'seed', 'entry', 'name', 'hand', 'ht', 'ioc', 'age'].map(c => `${s}_${c}`)),
  'score', 'best_of', 'round', 'minutes', ...['w', 'l'].flatMap(s => STATS.map(c => `${s}_${c}`)),
  'winner_rank', 'winner_rank_points', 'loser_rank', 'loser_rank_points'];
const csv = (cols, rows) => [cols.join(','), ...rows.map(r => cols.map(c => r[c] ?? '').join(','))].join('\n') + '\n';
const serve = (w, l) => Object.fromEntries([['w', w], ['l', l]].flatMap(([s, pts]) => STATS.map((c, i) =>
  [`${s}_${c}`, [3, 1, pts, Math.round(pts * 0.6), Math.round(pts * 0.4), Math.round(pts * 0.2), 9, 1, 2][i]])));

const NAMES = ['Xavier Xray', 'Ana-Belen Bravo', 'Carlos Charlie', 'Dan Delta', 'Emil Echo', 'Finn Foxtrot', 'Gus Golf', 'Hal Hotel', 'Ivo India', 'Jon Juliett', 'Kim Kilo', 'Leo Lima'];
const id = i => 301 + i;
let num = 0;
const match = (event, w, l, o = {}) => ({
  surface: 'Hard', draw_size: 32, tourney_level: 'A', best_of: 3, round: 'R32', score: '6-4 6-3', match_num: ++num, ...event,
  winner_id: id(w), winner_name: NAMES[w].replace('-', ' '), loser_id: id(l), loser_name: NAMES[l].replace('-', ' '), ...serve(60, 60), ...o,
});

const charts = { Overview: [], Rally: [], ServeDirection: [], NetPoints: [] };
/** One chart, with each player's serve points and points at the net. */
function chart(day, event, round, a, b, o = {}) {
  const [A, B] = [NAMES[a], NAMES[b]];
  const { sa = 60, sb = 60, netA = 12, netB = 12 } = o;
  const match_id = `${day}-M-${event}-${round}-${A.replaceAll(' ', '_').replace('-', '_')}-${B.replaceAll(' ', '_').replace('-', '_')}`;
  const all = sa + sb;
  const won = all / 2 + 6;
  for (const [p, s, r, w] of [[A, sa, sb, won], [B, sb, sa, all - won]]) {
    const serveWon = Math.round(s * 0.6);
    charts.Overview.push({ match_id, player: p, set: 'Total', serve_pts: s, aces: 3, dfs: 2, first_in: 36, first_won: serveWon - 10, second_in: 22, second_won: 10,
      return_pts: r, return_pts_won: w - serveWon, winners: 20, winners_fh: 10, winners_bh: 7, unforced: 18, unforced_fh: 9, unforced_bh: 7 });
    charts.Overview.push({ match_id, player: p, set: '1', serve_pts: 30, return_pts: 30, first_won: 1, second_won: 1, return_pts_won: 1 });
    charts.ServeDirection.push({ match_id, player: p, row: 'Total', deuce_wide: 99, deuce_middle: 99, deuce_t: 99, ad_wide: 99, ad_middle: 99, ad_t: 99 });
    charts.ServeDirection.push({ match_id, player: p, row: '1', deuce_wide: 10, deuce_middle: 2, deuce_t: 7, ad_wide: 8, ad_middle: 1, ad_t: 8 });
  }
  const long = 20;
  // The file has each length for all points, then again by who served, with the names swapped in the second.
  for (const [row, pts, w] of [['Total', all, won], ['1-3', all - 60, won - 36], ['4-6', 30, 16], ['7-9', long, 12], ['10', 10, 8]]) {
    charts.Rally.push({ match_id, server: A, returner: B, row, pts, pl1_won: w, pl2_won: pts - w });
    charts.Rally.push({ match_id, server: A, returner: B, row: `${row}-1`, pts: 1, pl1_won: 1, pl2_won: 0 });
    charts.Rally.push({ match_id, server: B, returner: A, row: `${row}-2`, pts: 1, pl1_won: 1, pl2_won: 0 });
  }
  if (netA) charts.NetPoints.push({ match_id, player: A, row: 'NetPoints', net_pts: netA, pts_won: Math.round(netA * 0.7) });
  if (netB) charts.NetPoints.push({ match_id, player: B, row: 'NetPoints', net_pts: netB, pts_won: Math.round(netB * 0.7) });
  charts.NetPoints.push({ match_id, player: A, row: 'Approach', net_pts: 99, pts_won: 99 });
}

let dir, home, built;
const source = () => join(dir, 'source'), charting = () => join(dir, 'charting');
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'otd-charts-'));
  home = join(dir, 'home');
  for (const d of ['source', 'charting']) mkdirSync(join(dir, d));
  const names = NAMES.map((n, i) => ({ player_id: id(i), name_first: n.split(' ')[0].replace('-', ' '), name_last: n.split(' ')[1], hand: i === 1 ? 'L' : 'R', dob: '20000105', ioc: 'AAA' }));
  const people = csv(['player_id', 'name_first', 'name_last', 'hand', 'dob', 'ioc', 'height', 'wikidata_id'], names);
  writeFileSync(join(source(), 'atp_players.csv'), people);
  writeFileSync(join(source(), 'wta_players.csv'), people);
  writeFileSync(join(source(), 'atp_rankings_current.csv'), csv(['ranking_date', 'rank', 'player', 'points'], [{ ranking_date: '20250106', rank: 7, player: 301, points: 700 }]));

  const matches = [];
  // Xray plays 11 matches and is at the net in half the points; so is whoever plays Xray.
  // Everyone else's 40 matches among themselves have 10%.
  const week = i => { const d = new Date(Date.UTC(2024, 0, 1 + 7 * i)); return d.toISOString().slice(0, 10).replaceAll('-', ''); };
  const later = (d, n) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6) + n)).toISOString().slice(0, 10).replaceAll('-', '');
  for (let i = 1; i < 12; i++) {
    const e = { tourney_id: `2024-${100 + i}`, tourney_name: `Town${i}`, tourney_date: week(i) };
    matches.push(match(e, 0, i));
    chart(later(e.tourney_date, 2), `Town${i}`, 'R32', 0, i, { netA: 60 + (i % 3), netB: 60 });
    for (let k = 0; k < 4 && matches.length < 51; k++) {
      const [a, b] = [1 + ((i + k) % 11), 1 + ((i + k + 1 + k) % 11)];
      if (a === b) continue;
      matches.push(match(e, a, b, { round: 'R64' }));
      chart(later(e.tourney_date, 1), `Town${i}`, 'R64', a, b);
    }
  }
  // The same two, the same round, two events two weeks apart: Bravo wins the first, Charlie the second.
  const spring = { tourney_id: '2025-300', tourney_name: 'Springfield Masters', tourney_date: '20250303', tourney_level: 'M', round: 'F' };
  const lake = { tourney_id: '2025-301', tourney_name: 'Lakeside', tourney_date: '20250317', round: 'F' };
  matches.push(match(spring, 1, 2), match(lake, 2, 1, serve(80, 80)));
  chart('20250316', 'Springfield', 'F', 1, 2, { netA: 0 });
  chart('20250323', 'Lakeside', 'F', 1, 2, { sa: 80, sb: 80 });
  charts.Overview.push({ ...charts.Overview.at(-2), serve_pts: 12, first_won: 3 }); // that chart is in the file again, cut short
  const e = { tourney_id: '2025-400', tourney_name: 'Harbour', tourney_date: '20250505' };
  matches.push(match(e, 3, 4, { round: 'R16' }), match(e, 5, 6, { round: 'R16', ...Object.fromEntries(Object.keys(serve(1, 1)).map(k => [k, ''])) }),
    match(e, 7, 8, { round: 'R16', ...Object.fromEntries(Object.keys(serve(1, 1)).map(k => [k, ''])) }));
  chart('20250507', 'Harbour', 'R16', 3, 4, { sa: 40, sb: 40 }); // a third of the match is missing
  chart('20250507', 'Harbour', 'R16', 5, 6);                     // no statistics to check it by, but enough points for 6-4 6-3
  chart('20250505', 'Harbour', 'R16', 5, 6, { sa: 20, sb: 20 }); // the same match, nearer in date, but cut short: the whole one counts
  chart('20250508', 'Harbour', 'R16', 5, 6);                     // and a second whole one
  chart('20250507', 'Harbour', 'R16', 7, 8, { sa: 34, sb: 34 }); // 68 points, and 6-4 6-3 takes 76
  chart('20250601', 'Elsewhere_CH', 'F', 9, 10);                 // not in the database
  // Impossible, just possible, and cut short.
  const s = { tourney_id: '2025-500', tourney_name: 'Riverside', tourney_date: '20250602' };
  matches.push(match(s, 1, 3, { round: 'F', score: '6-4 7-6(5)', ...serve(6, 8) }), match(s, 1, 4, { round: 'SF', score: '6-0 6-0', ...serve(24, 24) }),
    match(s, 3, 5, { round: 'SF', score: '4-3 RET', ...serve(12, 10) }), match(s, 1, 6, { round: 'QF', ...serve(60, 60), w_1stWon: 50 }),
    match(s, 3, 7, { round: 'QF', score: '6-3 6-3', ...serve(60, 20) }));
  writeFileSync(join(source(), 'atp_matches_2024.csv'), csv(COLS, matches.filter(m => m.tourney_date < '2025')));
  writeFileSync(join(source(), 'atp_matches_2025.csv'), csv(COLS, matches.filter(m => m.tourney_date > '2025')));
  writeFileSync(join(source(), 'wta_matches_2025.csv'), csv(COLS, [match(spring, 1, 2)]));
  for (const [part, rows] of Object.entries(charts)) writeFileSync(join(charting(), `charting-m-stats-${part}.csv`), csv(Object.keys(rows[0]), rows));
  writeFileSync(join(charting(), 'charting-m-matches.csv'), 'match_id\nnot read\n');

  built = join(home, 'tennis.duckdb');
  await sync({ source: source(), home, charting: charting() });
});
after(() => rmSync(dir, { recursive: true, force: true }));

async function query(path, sql) {
  const db = await DuckDBInstance.create(path, { access_mode: 'READ_ONLY' });
  const c = await db.connect();
  try { return (await c.runAndReadAll(sql)).getRowObjectsJson(); } finally { c.closeSync(); db.closeSync(); }
}
const meta = async path => Object.fromEntries((await query(path, 'SELECT key, value FROM dataset_info')).map(r => [r.key, r.value]));

test('a chart goes to the match it shows, by event and round, or nowhere', async () => {
  const rows = await query(built, `SELECT m.tourney_name AS t, p.name, c.played_on::VARCHAR AS d, c.serve_points AS s, m.year FROM charted_matches c
    JOIN matches m USING (match_id) JOIN players p USING (player_id) WHERE m.year = 2025 ORDER BY c.played_on, p.name`);
  assert.deepEqual(rows.map(r => [r.t, r.name, r.d, r.s]), [
    ['Springfield Masters', 'Ana Belen Bravo', '2025-03-16', 60], ['Springfield Masters', 'Carlos Charlie', '2025-03-16', 60],
    ['Lakeside', 'Ana Belen Bravo', '2025-03-23', 80], ['Lakeside', 'Carlos Charlie', '2025-03-23', 80],
    ['Harbour', 'Finn Foxtrot', '2025-05-07', 60], ['Harbour', 'Gus Golf', '2025-05-07', 60],
  ]);
  const info = JSON.parse((await meta(built)).charting);
  assert.deepEqual([info.not_in_database, info.incomplete, info.second_chart], [1, 3, 1]);
  assert.match((await meta(built)).attribution, /Match Charting Project/);
});

test('the counts are the player\'s own, on either side of the net', async () => {
  const rows = await query(built, `SELECT p.name, points, points_won, rally_1_3 AS s, rally_1_3_won AS sw, rally_7_9 AS l, rally_7_9_won AS lw, rally_10_plus AS x, rally_10_plus_won AS xw,
      net_points AS net, winners, unforced_errors AS ue, serve1_deuce_wide AS dw, serve1_ad_t AS adt FROM charted_matches c JOIN players p USING (player_id)
    WHERE match_id LIKE 'atp:2025-300:%' ORDER BY p.name`);
  assert.deepEqual(rows.map(r => Object.values(r)), [
    ['Ana Belen Bravo', 120, 66, 60, 30, 20, 12, 10, 8, 0, 20, 18, 10, 8], // never at the net: not in the file, so zero
    ['Carlos Charlie', 120, 54, 60, 30, 20, 8, 10, 2, 12, 20, 18, 10, 8],
  ]);
});

test('serve statistics that the score rules out count as missing; the rest stay', async () => {
  const rows = await query(built, `SELECT round, score, has_stats AS s, w_svpt AS w, w_ace AS a, stats_source AS src FROM matches WHERE tourney_name = 'Riverside' ORDER BY round, score`);
  assert.deepEqual(rows.map(r => Object.values(r)), [
    ['F', '6-4 7-6(5)', false, null, null, null],           // 14 points
    ['QF', '6-3 6-3', false, null, null, null],             // 80 in all, but 20 cannot be nine games
    ['QF', '6-4 6-3', false, null, null, null],             // more first-serve points won than first serves in
    ['SF', '4-3 RET', true, 12, 3, 'tennis_abstract'],      // cut short: the score may be a game out
    ['SF', '6-0 6-0', true, 24, 3, 'tennis_abstract'],      // 48 points: the fewest there can be
  ]);
  const left = JSON.parse((await meta(built)).statistics_left_out);
  assert.equal(left.matches, 3);
  assert.equal(left.match_ids.length, 3);
});

test('playing_style measures a player against the others\' matches, not their own', async () => {
  const was = process.env.OPENTENNISDATA_HOME;
  process.env.OPENTENNISDATA_HOME = home;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(b);
  const ask = async args => { const r = await c.callTool({ name: 'playing_style', arguments: args }); return { ...r, text: r.content.map(x => x.text).join('\n') }; };
  try {
    const x = await ask({ player: 'Xavier Xray' });
    const p = x.structuredContent.players[0];
    assert.deepEqual([p.matches, p.charted_matches, p.charted_points], [11, 11, 1320]);
    const net = p.traits.find(t => t.trait === 'net_points');
    // 672 of 1320 points. The others: 10%, a little less for the two finals of 2025. With Xray's own matches in it, it would be 18%.
    assert.deepEqual([net.pct, net.others_pct, net.difference, net.verdict], [50.9, 9.8, 41.1, 'higher']);
    assert.match(x.text, /11 of 11 matches charted/);
    assert.match(x.text, /Match Charting Project/);
    // Everyone serves the same way: no difference, whatever the other traits say.
    assert.equal(p.traits.find(t => t.trait === 'serve_ad_t').verdict, 'like_others');

    const thin = await ask({ player: 'Xavier Xray', since: '2024-03-01', trait: 'net_points' });
    assert.equal(thin.structuredContent.players[0].traits[0].verdict, 'too_few');
    assert.match(thin.text, /too few charted matches to judge/);
    const none = await ask({ player: 'Hal Hotel', surface: 'Clay' });
    assert.ok(!none.isError);
    assert.match(none.text, /does not say how they play/);

    const list = await ask({ tour: 'atp', trait: 'net_points' });
    assert.equal(list.structuredContent.tour_list.leaders[0].name, 'Xavier Xray');
    assert.ok(list.structuredContent.tour_list.leaders.every(l => l.charted_matches >= 10));
    const two = await ask({ player: 'Xavier Xray', compare_with: 'Ana Belen Bravo', trait: 'serve_deuce_wide' });
    assert.equal(two.structuredContent.players.length, 2);
    assert.match(two.text, /Ana Belen Bravo is left-handed/);
    assert.ok((await ask({ player: 'Xavier Xray', tour: 'atp', compare_with: 'wta:302' })).isError);
    assert.ok((await ask({ tour: 'atp' })).isError);
  } finally {
    await c.close();
    if (was === undefined) delete process.env.OPENTENNISDATA_HOME; else process.env.OPENTENNISDATA_HOME = was;
  }
});

test('style verdicts: past the margin, within it, within what charters differ by, or too few', () => {
  // Ten matches of 100 points, all with the same count.
  const r = (each, others, matches = 10) => { const n = 100, d = each - others; return { matches, x: each * matches, n: n * matches, expected: others * matches, dd: d * d * matches, dn: d * n * matches, nn: n * n * matches }; };
  assert.equal(judgeTrait('net_points', r(12, 10)).verdict, 'higher');
  assert.equal(judgeTrait('net_points', r(9, 10)).verdict, 'lower');
  assert.equal(judgeTrait('net_points', r(10, 10)).verdict, 'like_others');
  assert.equal(judgeTrait('winners', r(11, 10)).verdict, 'like_others');
  assert.equal(judgeTrait('winners', r(12, 10)).verdict, 'higher');
  assert.equal(judgeTrait('net_points', r(30, 10, 9)).verdict, 'too_few');
});

test('sync keeps the charting files, leaves them out on request, and refuses wrong ones', async () => {
  const other = join(dir, 'other-home'), log = [];
  const go = o => sync({ home: other, log: l => log.push(l), ...o });
  await go({ source: source(), charting: charting() });
  assert.deepEqual(readdirSync(join(other, 'csv/charting')).sort(), CHARTING_FILES.filter(f => f.startsWith('charting-m-')).sort());
  await go({ source: source() });
  assert.ok(log.some(l => /Keeping the Match Charting Project files/.test(l)));
  assert.ok((await meta(join(other, 'tennis.duckdb'))).charting);
  await go({ source: source(), charting: false });
  assert.equal((await meta(join(other, 'tennis.duckdb'))).charting, undefined);
  assert.equal((await query(join(other, 'tennis.duckdb'), 'SELECT count(*)::INT AS n FROM charted_matches'))[0].n, 0);
  assert.ok(!existsSync(join(other, 'csv/charting')));

  await assert.rejects(go({ source: source(), charting: source() }), /No charting files in .*tennis_MatchChartingProject/);
  await assert.rejects(go({ source: source(), charting: join(dir, 'nowhere') }), /Not a folder/);
  const part = join(dir, 'part');
  mkdirSync(part);
  copyFileSync(join(charting(), 'charting-m-stats-Rally.csv'), join(part, 'charting-m-stats-Rally.csv'));
  await assert.rejects(go({ source: source(), charting: part }), /not charting-m-stats-Overview\.csv/);
  for (const f of CHARTING_FILES.filter(f => f.startsWith('charting-m-'))) writeFileSync(join(part, f), 'a,b\n1,2\n');
  await assert.rejects(go({ source: source(), charting: part }), /is not a Match Charting Project file/);
  assert.throws(() => execFileSync(process.execPath, ['dist/cli.js', 'sync', '--charting', part, '--no-charting'], { stdio: 'pipe' }), /do not go together/);
});
