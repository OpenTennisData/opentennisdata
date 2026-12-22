// The ten tools against a built database, checked against known records.
// Skipped when no database is present (run `opentennisdata sync` first, or
// set OPENTENNISDATA_HOME).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ATTRIBUTION, FULL_CREDIT_URL } from '../dist/notes.js';
import { dbPath } from '../dist/paths.js';
import { createServer } from '../dist/server.js';

const skip = existsSync(dbPath()) ? false : `no database at ${dbPath()}`;
let client;

before(async () => {
  if (skip) return;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
});
after(async () => { await client?.close(); });

async function call(name, args) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map(c => c.text).join('\n');
  if (!r.isError) {
    assert.ok(Array.isArray(r.structuredContent.coverage_notes), `${name}: coverage_notes`);
    assert.equal(r.structuredContent.attribution, ATTRIBUTION, `${name}: attribution`);
    assert.ok(text.includes(ATTRIBUTION), `${name}: credit line in the text`);
  }
  assert.doesNotMatch(text, /smashpoint/i, `${name}: no sponsor line in tool results`);
  return { ...r, text, data: r.structuredContent };
}

test('the short credit links to a section that gives the full one', () => {
  assert.match(ATTRIBUTION, /^Data from Tennis Abstract\. /);
  assert.ok(ATTRIBUTION.endsWith(FULL_CREDIT_URL));
  const page = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  const section = page.split(`id="${new URL(FULL_CREDIT_URL).hash.slice(1)}"`)[1]?.split('</section>')[0] ?? '';
  assert.match(section, /Jeff Sackmann/);
  assert.match(section, /creativecommons\.org\/licenses\/by-nc-sa\/4\.0/);
});

test('the skills give the same credit line as the tools', () => {
  for (const skill of ['data-integrity-guardrails', 'match-preview', 'prime-versus-prime']) {
    const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), 'utf8');
    assert.ok(text.includes(ATTRIBUTION), `${skill}: credit line`);
  }
});

test('the ten tools are there, read-only', { skip }, async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [
    'data_coverage', 'elo', 'head_to_head', 'player_matches', 'player_profile',
    'ranking_history', 'run_sql', 'search_players', 'surface_splits', 'tournament_draw',
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
});

test('without run_sql (the hosted set-up) nothing mentions it', { skip }, async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ sql: false }).connect(a);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(b);
  try {
    const { tools } = await c.listTools();
    assert.equal(tools.length, 9);
    assert.ok(!tools.some(t => t.name === 'run_sql'));
    for (const t of tools) assert.doesNotMatch(t.description ?? '', /run_sql/, t.name);
    const text = c.getInstructions() ?? '';
    assert.match(text, /This server has no run_sql/);
    assert.doesNotMatch(text, /run_sql takes/);
    assert.doesNotMatch(text, /SQL count/);
  } finally {
    await c.close();
  }
  // The default server still offers it and says so.
  assert.match(client.getInstructions() ?? '', /run_sql takes read-only DuckDB SQL/);
});

// A query that keeps every core busy until its time limit stops it.
const SLOW_SQL = 'SELECT count(*) FROM range(200000) a, range(200000) b WHERE (a.range * b.range) % 7 = 3';

async function connected(opts) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(opts).connect(a);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(b);
  return c;
}
const textOf = r => r.content.map(x => x.text).join('\n');

test('a slow run_sql query does not hold up the other tools', { skip }, async () => {
  const c = await connected({ sqlTimeoutMs: 2000 });
  try {
    const finished = [];
    const slow = c.callTool({ name: 'run_sql', arguments: { sql: SLOW_SQL } }).then(r => { finished.push('sql'); return r; });
    await new Promise(r => setTimeout(r, 200));
    const h2h = await c.callTool({ name: 'head_to_head', arguments: { player_a: 'Alcaraz', player_b: 'Sinner' } });
    finished.push('head_to_head');
    assert.ok(!h2h.isError, textOf(h2h));
    const r = await slow;
    assert.match(textOf(r), /longer than 2s and was stopped/);
    assert.deepEqual(finished, ['head_to_head', 'sql'], 'head_to_head waited for the slow query');
  } finally {
    await c.close();
  }
});

test('run_sql refuses queries past its queue cap, then recovers', { skip }, async () => {
  const c = await connected({ sqlTimeoutMs: 1000, sqlMaxPending: 2 });
  try {
    const q = () => c.callTool({ name: 'run_sql', arguments: { sql: SLOW_SQL } });
    const [r1, r2, r3] = await Promise.all([q(), q(), q()]);
    assert.match(textOf(r1), /longer than 1s/);
    assert.match(textOf(r2), /longer than 1s/);
    assert.equal(r3.isError, true);
    assert.match(textOf(r3), /run_sql is busy: 2 queries are running or waiting/);
    const after = await c.callTool({ name: 'run_sql', arguments: { sql: 'SELECT 1 AS one' } });
    assert.ok(!after.isError, textOf(after));
  } finally {
    await c.close();
  }
});

test('run_sql keeps to a per-caller limit when the server sets one', { skip }, async () => {
  const waits = [0, 30_000];
  const c = await connected({ sqlLimit: { perMinute: 2, take: () => waits.shift() ?? 0 } });
  try {
    const { tools } = await c.listTools();
    assert.match(tools.find(t => t.name === 'run_sql').description, /At most 2 queries a minute/);
    const q = () => c.callTool({ name: 'run_sql', arguments: { sql: 'SELECT 1 AS one' } });
    assert.ok(!(await q()).isError);
    const refused = await q();
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /2 queries a minute per caller\. Try again in 30s/);
  } finally {
    await c.close();
  }
});

test('Federer: 1251-275, 103 titles', { skip }, async () => {
  const r = await call('player_profile', { player: 'Roger Federer' });
  assert.equal(r.data.player.player_id, 'atp:103819');
  assert.equal(r.data.career_tour_level.wins, 1251);
  assert.equal(r.data.career_tour_level.losses, 275);
  assert.equal(r.data.titles_total, 103);
  assert.equal(r.data.titles_by_category.grand_slam, 20);
});

test('Djokovic: 101 titles, 24 Slams, 7 year-end finals (one by walkover)', { skip }, async () => {
  const r = await call('player_profile', { player: 'Novak Djokovic' });
  assert.equal(r.data.titles_total, 101);
  assert.equal(r.data.titles_by_category.grand_slam, 24);
  assert.equal(r.data.titles_by_category.tour_finals, 7);
  assert.equal(r.data.titles_by_category.masters, 40);
});

test('Serena Williams: 73 titles, 23 Slams', { skip }, async () => {
  const r = await call('player_profile', { player: 'Serena Williams' });
  assert.equal(r.data.titles_total, 73);
  assert.equal(r.data.titles_by_category.grand_slam, 23);
});

test('head to head: Djokovic-Nadal 31-29, Federer-Nadal 16-24, Serena-Venus 19-12', { skip }, async () => {
  const dn = await call('head_to_head', { player_a: 'Djokovic', player_b: 'Nadal' });
  assert.deepEqual([dn.data.a_wins, dn.data.b_wins], [31, 29]);
  const fn = await call('head_to_head', { player_a: 'Federer', player_b: 'Nadal' });
  assert.deepEqual([fn.data.a_wins, fn.data.b_wins], [16, 24]);
  const sv = await call('head_to_head', { player_a: 'Serena', player_b: 'Venus' });
  assert.deepEqual([sv.data.a_wins, sv.data.b_wins], [19, 12]);
  assert.ok(sv.data.walkovers >= 1, 'walkovers are listed apart');
});

test('match lists total deciding sets, name each event by its season, and give the current run', { skip }, async () => {
  // Gauff on clay in 2026: 10-4, eight of the 14 to a deciding set (4-4).
  const g = await call('player_matches', { player: 'Gauff', surface: 'Clay', year: 2026, limit: 3 });
  assert.equal(g.data.wins, 10);
  assert.equal(g.data.losses, 4);
  assert.deepEqual(g.data.deciding_sets, { won: 4, lost: 4 });
  assert.match(g.text, /10–4; deciding sets 4–4/);
  // The United Cup final dated 2024-12-27 is the 2025 edition.
  const h = await call('head_to_head', { player_a: 'Swiatek', player_b: 'Gauff' });
  const uc = h.data.matches.find(m => m.date === '2024-12-27');
  assert.equal(uc.season, 2025);
  assert.match(h.text, /2024-12-27 \(2025 season\) United Cup F/);
  assert.ok(h.data.coverage_notes.some(n => /United Cup dated 2024-12-27 is the 2025 edition/.test(n)));
  const madrid = h.data.matches.find(m => m.date === '2025-04-22');
  assert.equal(madrid.season, 2025);
  assert.doesNotMatch(h.text, /2025-04-22 \(/, 'no season tag when it matches the date');
  // Gauff's run of four, oldest first, each named by season and round.
  assert.equal(h.data.current_run.winner, 'b');
  assert.equal(h.data.current_run.wins, 4);
  assert.deepEqual(h.data.current_run.matches.map(m => `${m.tournament} ${m.season} ${m.round}`),
    ['Riyadh Finals 2024 RR', 'United Cup 2025 F', 'Madrid 2025 SF', 'United Cup 2026 SF']);
  assert.match(h.text, /Current run: Coco Gauff has won the last 4 meetings, oldest first: Riyadh Finals 2024 round robin \(Hard\), United Cup 2025 final \(Hard\), Madrid 2025 semifinal \(Clay\), United Cup 2026 semifinal \(Hard\)\./);
  // A run of one gets no line: Djokovic won their last meeting.
  const dn = await call('head_to_head', { player_a: 'Djokovic', player_b: 'Nadal', limit: 1 });
  assert.equal(dn.data.current_run.wins, 1);
  assert.doesNotMatch(dn.text, /Current run/);
});

test('ATP and WTA ids overlap: ids carry the tour, bare numbers are refused', { skip }, async () => {
  const sql = await call('run_sql', { sql: `SELECT a.player_id AS atp, w.player_id AS wta, a.name AS atp_name, w.name AS wta_name
    FROM players a JOIN players w ON a.source_id = w.source_id AND a.tour = 'atp' AND w.tour = 'wta' WHERE a.matches > 0 AND w.matches > 0 LIMIT 1` });
  assert.equal(sql.data.rows.length, 1);
  const { atp, wta, atp_name, wta_name } = sql.data.rows[0];
  const a = await call('player_profile', { player: atp });
  const w = await call('player_profile', { player: wta });
  assert.equal(a.data.player.name, atp_name);
  assert.equal(w.data.player.name, wta_name);
  const bare = await call('player_profile', { player: atp.split(':')[1] });
  assert.equal(bare.isError, true);
  assert.match(bare.text, /bare number/);
});

test('names: ambiguous refused with candidates, other tour reported, typo flagged', { skip }, async () => {
  const w = await call('player_profile', { player: 'Williams' });
  assert.equal(w.isError, true);
  assert.match(w.text, /Serena Williams/);
  const cross = await call('head_to_head', { player_a: 'Sinner', player_b: 'Serena Williams' });
  assert.equal(cross.isError, true);
  assert.match(cross.text, /ATP .* WTA/);
  const typo = await call('player_matches', { player: 'Djokovich', limit: 1 });
  assert.equal(typo.data.player.player_id, 'atp:104925');
  assert.ok(typo.data.coverage_notes.some(n => /closest spelling/.test(n)));
});

test('events are linked across years and renames', { skip }, async () => {
  const iw = await call('tournament_draw', { tournament: 'Indian Wells', tour: 'atp', year: 1985 });
  assert.equal(iw.data.event.event_id, 'atp:indian-wells-masters');
  assert.ok(iw.data.event.first_year <= 1976 && iw.data.event.editions >= 50);
  const both = await call('tournament_draw', { tournament: 'Wimbledon', year: 2019 });
  assert.equal(both.isError, true, 'Wimbledon is on both tours: ask which');
  const w = await call('tournament_draw', { tournament: 'Wimbledon', year: 2019, tour: 'atp' });
  assert.equal(w.data.edition.champion_name, 'Novak Djokovic');
  assert.equal(w.data.rounds[0].round, 'F');
  assert.equal(w.data.rounds.reduce((s, r) => s + r.matches.length, 0), 127);
});

test('an empty statistic is empty, never zero', { skip }, async () => {
  // Rod Laver and Chris Evert played before statistics were kept.
  for (const player of ['Rod Laver', 'Chris Evert', 'Steffi Graf']) {
    const r = await call('surface_splits', { player });
    assert.equal(r.data.baseline.hold_pct, null, player);
    assert.equal(r.data.baseline.serve_points_won_pct, null, player);
    assert.ok(r.data.coverage_notes.some(n => /empty, not zero/.test(n)), player);
  }
  // Borg's 1991-93 comeback has statistics; his prime does not.
  const borg = await call('surface_splits', { player: 'Bjorn Borg' });
  assert.ok(borg.data.baseline.matches_with_stats < 20);
  assert.ok(borg.data.coverage_notes.some(n => /rest on the \d+ of \d+ matches/.test(n)));
});

test('WTA hold and break before 2015 rest on fewer matches, and say so', { skip }, async () => {
  const r = await call('surface_splits', { player: 'Serena Williams', since: '2008', until: '2014' });
  assert.ok(r.data.baseline.matches_with_stats > r.data.baseline.matches_with_game_stats);
  assert.ok(r.data.coverage_notes.some(n => /service games/.test(n)));
});

test('Elo: Sinner tops the ATP list; cross-tour comparison refused; estimate labelled', { skip }, async () => {
  const top = await call('elo', { tour: 'atp', top: 3 });
  assert.equal(top.data.ratings[0].name, 'Jannik Sinner');
  const cross = await call('elo', { player: 'Sabalenka', opponent: 'Djokovic' });
  assert.equal(cross.isError, true);
  assert.match(cross.text, /no win chance or verdict/, 'the data cannot answer a cross-tour match-up: say so');
  const pvp = await call('elo', { player: 'Federer', opponent: 'Sinner', use_best_52_weeks: true });
  assert.equal(pvp.data.comparison.meetings.played, 0);
  assert.ok(pvp.data.coverage_notes.some(x => /never met in a tour-level match/.test(x)), 'say they never met');
  const grass = pvp.data.comparison.rows.find(r => r.scope === 'Grass');
  assert.ok(grass.win_prob_bo5 > grass.win_prob_bo3 && grass.win_prob_bo3 > 0.5);
  assert.ok(pvp.data.coverage_notes.some(n => /estimates from Elo/.test(n)));
  // Sinner peaked during Roland Garros 2026 and lost later in it: the peak and the
  // lower latest rating share the event's start date, and the result says why.
  const sinner = await call('elo', { player: 'Sinner' });
  assert.ok(sinner.data.coverage_notes.some(n => /Overall and Clay peaks dated 2026-05-25 came earlier in that event/.test(n)));
  const federer = await call('elo', { player: 'Federer' });
  assert.ok(!federer.data.coverage_notes.some(n => /came earlier in that event/.test(n)));
});

test('rankings: top of the latest list and a player history', { skip }, async () => {
  const wta = await call('ranking_history', { tour: 'wta', top: 3 });
  assert.equal(wta.data.rankings.length, 3);
  assert.equal(wta.data.rankings[0].rank, 1);
  const s = await call('ranking_history', { player: 'Sinner', resolution: 'year_end' });
  assert.equal(s.data.summary.best_rank, 1);
});

test('data_coverage reports dates, license and measured shares', { skip }, async () => {
  const r = await call('data_coverage', { tour: 'atp', include_schema: true });
  assert.match(r.data.dataset.license, /CC BY-NC-SA 4\.0/);
  assert.ok(r.data.dataset.data_through.atp.last_match);
  const pre = r.data.coverage.find(c => c.column_name === 'has_stats' && c.period === 1980);
  assert.equal(pre.filled_share, 0);
  assert.ok(r.data.tables.some(t => t.name === 'player_matches'));
});

test('run_sql: one SELECT only, no files, no URLs, time limit', { skip }, async () => {
  const ok = await call('run_sql', { sql: "SELECT count(*) AS n FROM matches WHERE tour = 'atp'" });
  assert.ok(ok.data.rows[0].n > 100000);
  for (const sql of [
    'DELETE FROM matches',
    "COPY (SELECT 1) TO '/tmp/otd-test.csv'",
    "SELECT * FROM read_csv('/etc/hosts')",
    "SELECT * FROM read_parquet('https://example.com/x.parquet')",
    "ATTACH '/tmp/otd-test.db'",
    'SELECT 1; SELECT 2',
    "INSTALL httpfs",
    "SET enable_external_access = true",
  ]) {
    const r = await call('run_sql', { sql });
    assert.equal(r.isError, true, `refused: ${sql}`);
  }
  const capped = await call('run_sql', { sql: 'SELECT * FROM matches', max_rows: 5 });
  assert.equal(capped.data.rows.length, 5);
  assert.equal(capped.data.truncated, true);
});

test('Elo forecasts are calibrated: expected upsets match actual upsets', { skip }, async () => {
  const cal = await call('run_sql', { sql: 'SELECT tour, best_of, basis, k FROM elo_calibration' });
  const k = Object.fromEntries(cal.data.rows.map(r => [`${r.tour}:${r.best_of}:${r.basis}`, r.k]));
  assert.ok(k['atp:3:blend'] < 0.95, 'raw Elo is too sure of the favourite in best of 3');
  assert.ok(k['atp:5:blend'] > k['atp:3:blend'], 'best of 5 is more predictable');
  const r = await call('run_sql', { sql: `SELECT m.tour, m.best_of,
      avg((w.forecast_win_prob < 0.5)::INT) AS actual, avg(least(w.forecast_win_prob, 1 - w.forecast_win_prob)) AS expected
    FROM matches m
    JOIN elo_ratings w ON w.match_id = m.match_id AND w.player_id = m.winner_id
    JOIN elo_ratings l ON l.match_id = m.match_id AND l.player_id = m.loser_id
    WHERE m.outcome = 'completed' AND m.category NOT IN ('team', 'other') AND w.matches_played >= 20 AND l.matches_played >= 20
    GROUP BY ALL HAVING count(*) > 1000` });
  for (const row of r.data.rows) {
    assert.ok(Math.abs(row.actual - row.expected) < 0.01, `${row.tour} best of ${row.best_of}: ${row.actual} vs ${row.expected}`);
  }
});
