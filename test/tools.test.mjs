// The tools against a built database, checked against known records.
// Skipped when no database is present (build one from your own files with
// `opentennisdata sync --source <folder>`, or set OPENTENNISDATA_HOME).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ATTRIBUTION, ATTRIBUTION_WITH_TML, FULL_CREDIT_URL } from '../dist/notes.js';
import { dbPath } from '../dist/paths.js';
import { VERSION, createServer } from '../dist/server.js';

const skip = existsSync(dbPath()) ? false : `no database at ${dbPath()}`;
let client;
// Who the database under test says its rows come from: with TennisMyLife's
// matches or without.
let withTml = false;
let credit = ATTRIBUTION;

before(async () => {
  if (skip) return;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer().connect(a);
  client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const r = await client.callTool({ name: 'run_sql', arguments: { sql: "SELECT count(*) AS n FROM matches WHERE source = 'tennismylife'" } });
  withTml = !r.isError && Number(r.structuredContent.rows[0].n) > 0;
  if (withTml) credit = ATTRIBUTION_WITH_TML;
});
after(async () => { await client?.close(); });

async function call(name, args) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map(c => c.text).join('\n');
  if (!r.isError) {
    assert.ok(Array.isArray(r.structuredContent.coverage_notes), `${name}: coverage_notes`);
    assert.equal(r.structuredContent.attribution, credit, `${name}: attribution`);
    assert.ok(text.includes(credit), `${name}: credit line in the text`);
  }
  assert.doesNotMatch(text, /smashpoint/i, `${name}: no sponsor line in tool results`);
  return { ...r, text, data: r.structuredContent };
}

test('the short credit links to a section that gives the full one', () => {
  assert.match(ATTRIBUTION, /^Data from Tennis Abstract\. /);
  assert.match(ATTRIBUTION_WITH_TML, /^Data from Tennis Abstract and TennisMyLife\. /);
  for (const line of [ATTRIBUTION, ATTRIBUTION_WITH_TML]) assert.ok(line.endsWith(FULL_CREDIT_URL));
  const page = readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
  const section = page.split(`id="${new URL(FULL_CREDIT_URL).hash.slice(1)}"`)[1]?.split('</section>')[0] ?? '';
  assert.match(section, /Jeff Sackmann/);
  assert.match(section, /stats\.tennismylife\.org/);
  assert.match(section, /creativecommons\.org\/licenses\/by-nc-sa\/4\.0/);
});

test('every page of the site is in the sitemap, with its main address and a link preview', () => {
  const site = new URL('../site/', import.meta.url);
  const main = readdirSync(site).filter(f => f.endsWith('.html')).map(f => {
    const address = `https://opentennisdata.com/${f === 'index.html' ? '' : f.replace(/\.html$/, '')}`;
    const page = readFileSync(new URL(f, site), 'utf8');
    assert.ok(page.includes(`<link rel="canonical" href="${address}">`), f);
    assert.ok(page.includes(`<meta property="og:url" content="${address}">`), `${f}: link preview`);
    const image = page.match(/<meta property="og:image" content="https:\/\/opentennisdata\.com\/([^"]+)">/)?.[1];
    assert.ok(image && existsSync(new URL(image, site)), `${f}: preview image`);
    return address;
  });
  const listed = [...readFileSync(new URL('sitemap.xml', site), 'utf8').matchAll(/<loc>(.*?)<\/loc>/g)].map(m => m[1]);
  assert.deepEqual(listed.sort(), main.sort());
});

test('nothing public offers the data as a download', () => {
  const root = new URL('../', import.meta.url), read = f => readFileSync(new URL(f, root), 'utf8');
  const pages = readdirSync(new URL('site/', root)).filter(f => /\.(html|txt|xml)$/.test(f)).map(f => `site/${f}`);
  for (const f of [...pages, 'README.md', 'DATA_LICENSE.md', 'plugin/README.md', 'server.json', 'Dockerfile']) {
    assert.doesNotMatch(read(f), /opentennisdata\/releases|DataDownload|opentennisdata sync(?! --source)|\.parquet/, f);
  }
  const about = JSON.parse(read('site/index.html').match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(about['@type'], 'SoftwareApplication');
  assert.match(about.creditText, /Tennis Abstract and TennisMyLife/);
});

test('llms.txt lists every skill, gives the credit, and its links lead somewhere', () => {
  const site = new URL('../site/', import.meta.url);
  const text = readFileSync(new URL('llms.txt', site), 'utf8');
  assert.match(text, /^# Open Tennis Data\n\n> /);
  // The site serves .txt without a character set, so anything but ASCII could come out garbled.
  assert.match(text, /^[\n\x20-\x7e]*$/);
  for (const part of [/Jeff Sackmann/, /CC BY-NC-SA 4\.0/, /stats\.tennismylife\.org/]) assert.match(text, part);
  assert.doesNotMatch(text, /smashpoint/i, 'no sponsor line in what agents read');
  const skills = readdirSync(new URL('../skills/', import.meta.url), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name);
  for (const s of skills) assert.ok(text.includes(`/main/skills/${s}/SKILL.md)`), s);
  for (const [, file] of text.matchAll(/raw\.githubusercontent\.com\/OpenTennisData\/opentennisdata\/main\/([^)\s]+)/g)) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), file);
  }
  for (const [, page] of text.matchAll(/https:\/\/opentennisdata\.com\/([a-z-]+)/g)) {
    assert.ok(existsSync(new URL(`${page}.html`, site)), page);
  }
  for (const f of readdirSync(site).filter(f => f.endsWith('.html'))) {
    assert.ok(readFileSync(new URL(f, site), 'utf8').includes('<link rel="describedby" type="text/plain" href="https://opentennisdata.com/llms.txt">'), f);
  }
});

test('the MCP registry entry names this server, its version and files that exist', () => {
  const read = f => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  const [entry, pkg] = [read('server.json'), read('package.json')];
  assert.equal(entry.name, pkg.mcpName);
  assert.equal(entry.version, pkg.version);
  assert.equal(entry.version, VERSION);
  assert.ok(entry.description.length <= 100, 'the registry takes 100 characters');
  assert.deepEqual(entry.remotes, [{ type: 'streamable-http', url: 'https://mcp.opentennisdata.com/mcp' }]);
  for (const { src } of entry.icons) assert.ok(existsSync(new URL(src.replace('https://opentennisdata.com/', '../site/'), import.meta.url)), src);
});

test('every skill has a header that YAML can read', () => {
  const dir = new URL('../skills/', import.meta.url);
  for (const skill of readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
    const header = readFileSync(new URL(`${skill}/SKILL.md`, dir), 'utf8').match(/^---\n([\s\S]*?)\n---\n/)?.[1];
    assert.ok(header, skill);
    const fields = header.split('\n').map(line => line.match(/^([a-z-]+): (.+)$/));
    assert.ok(fields.every(Boolean), `${skill}: one field per line`);
    // Unquoted, a colon and a space start a new field, and " #" a comment: the whole header is then lost.
    for (const [, field, value] of fields) assert.doesNotMatch(value, /: | #|^["'\[{&*!|>%@`]/, `${skill}: ${field}`);
    assert.equal(fields.find(f => f[1] === 'name')?.[2], skill);
    assert.ok(fields.find(f => f[1] === 'description')?.[2].length <= 1024, `${skill}: description`);
  }
});

test('the directory plugin holds the same skills, license, icon and version', () => {
  const at = f => new URL(`../${f}`, import.meta.url);
  const files = dir => readdirSync(at(dir), { recursive: true, withFileTypes: true }).filter(d => d.isFile() && d.name !== '.DS_Store')
    .map(d => `${d.parentPath}/${d.name}`.split(`${dir}/`).at(-1)).sort();
  assert.deepEqual(files('plugin/skills'), files('skills'), 'run node scripts/plugin.mjs');
  const pairs = [...files('skills').map(f => [`skills/${f}`, `plugin/skills/${f}`]), ['LICENSE', 'plugin/LICENSE'], ['site/icon.png', 'plugin/assets/icon.png']];
  for (const [a, b] of pairs) assert.ok(readFileSync(at(a)).equals(readFileSync(at(b))), `${b}: run node scripts/plugin.mjs`);
  const read = f => JSON.parse(readFileSync(at(f), 'utf8'));
  for (const f of ['plugin/plugin.json', 'plugin/.claude-plugin/plugin.json']) assert.equal(read(f).version, VERSION, f);
  for (const f of ['plugin/mcp.json', 'plugin/.mcp.json']) assert.equal(read(f).mcpServers.opentennisdata.url, 'https://mcp.opentennisdata.com/mcp', f);
  const { interface: listing, review } = read('plugin/plugin.json').extensions['com.openai'];
  assert.ok(listing.displayName.length <= 30 && listing.shortDescription.length <= 30 && listing.longDescription.length <= 4000);
  assert.ok(listing.defaultPrompt.length <= 3 && listing.defaultPrompt.every(p => p.length <= 128));
  assert.equal(review.test_cases.positive.length, 5);
  assert.equal(review.test_cases.negative.length, 3);
});

test('the skills give the same credit line as the tools', () => {
  for (const skill of ['data-integrity-guardrails', 'match-preview', 'prime-versus-prime']) {
    const text = readFileSync(new URL(`../skills/${skill}/SKILL.md`, import.meta.url), 'utf8');
    assert.ok(text.includes(ATTRIBUTION_WITH_TML), `${skill}: credit line`);
  }
});

test('the thirteen tools are there, read-only', { skip }, async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [
    'data_coverage', 'elo', 'head_to_head', 'leaders', 'player_matches', 'player_profile',
    'playing_style', 'pressure', 'ranking_history', 'run_sql', 'search_players', 'surface_splits', 'tournament_draw',
  ]);
  for (const t of tools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  const inLlms = [...readFileSync(new URL('../site/llms.txt', import.meta.url), 'utf8').matchAll(/^- `([a-z_]+)`:/gm)].map(m => m[1]);
  assert.deepEqual(inLlms.sort(), tools.map(t => t.name).sort(), 'the tools in llms.txt');
});

test('without run_sql (the hosted set-up) nothing mentions it', { skip }, async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer({ sql: false }).connect(a);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(b);
  try {
    const { tools } = await c.listTools();
    assert.equal(tools.length, 12);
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

test('Djokovic: 101 titles (102 with Beijing 2026), 24 Slams, 7 year-end finals (one by walkover)', { skip }, async () => {
  const r = await call('player_profile', { player: 'Novak Djokovic' });
  assert.equal(r.data.titles_total, withTml ? 102 : 101);
  assert.equal(r.data.coverage_notes.some(n => /Weekly rankings stop at 2026-06-08/.test(n)), withTml, 'say so when rankings end before the matches');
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
  assert.equal(sinner.data.coverage_notes.some(n => /Overall and Clay peaks dated 2026-05-25 came earlier in that event/.test(n)), !withTml, 'only while that event is his latest');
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

// ── leaders ──

const names = r => r.data.leaders.map(x => x.name);

test('leaders: titles and wins match the known records and the other tools', { skip }, async () => {
  const men = await call('leaders', { tour: 'atp', stat: 'titles', limit: 3 });
  assert.deepEqual(men.data.leaders.map(x => [x.name, x.value]), [['Jimmy Connors', 109], ['Roger Federer', 103], ['Novak Djokovic', withTml ? 102 : 101]]);
  const slams = await call('leaders', { tour: 'wta', stat: 'titles', category: ['grand_slam'], limit: 3 });
  assert.deepEqual(slams.data.leaders.map(x => [x.name, x.value]), [['Serena Williams', 23], ['Steffi Graf', 22], ['Martina Navratilova', 18]]);
  assert.equal(slams.data.ties_left_out, 1, 'Evert has 18 too, and the answer says one more is level');
  assert.match(slams.text, /1 more level with the last one listed/);
  const wimbledon = await call('leaders', { tour: 'atp', stat: 'titles', tournament: 'Wimbledon', limit: 1 });
  assert.deepEqual([names(wimbledon)[0], wimbledon.data.leaders[0].value], ['Roger Federer', 8]);
  const grass = await call('leaders', { tour: 'atp', stat: 'matches_won', surface: 'Grass', limit: 1 });
  assert.deepEqual([names(grass)[0], grass.data.leaders[0].value], ['Roger Federer', 192]);
  const y2023 = await call('leaders', { tour: 'wta', stat: 'titles', year: 2023, limit: 1 });
  assert.deepEqual([names(y2023)[0], y2023.data.leaders[0].value], ['Iga Swiatek', 6]);
  // The same player, the same numbers as player_profile.
  const rate = await call('leaders', { tour: 'atp', stat: 'win_pct', limit: 1 });
  const top = rate.data.leaders[0];
  const profile = await call('player_profile', { player: top.player_id });
  assert.deepEqual([top.wins, top.losses, top.value], [profile.data.career_tour_level.wins, profile.data.career_tour_level.losses, profile.data.career_tour_level.win_pct]);
});

test('leaders: the longest winning streaks, and what ended them', { skip }, async () => {
  const men = await call('leaders', { tour: 'atp', stat: 'win_streak', limit: 7 });
  assert.deepEqual(men.data.leaders.map(x => [x.name, x.value]), [['Bjorn Borg', 49], ['Bjorn Borg', 48], ['Guillermo Vilas', 46],
    ['Ivan Lendl', 44], ['Novak Djokovic', 43], ['John McEnroe', 42], ['Roger Federer', 41]]);
  const djokovic = men.data.leaders[4];
  assert.deepEqual([djokovic.ended_by, djokovic.ended_tournament, djokovic.ended_season, djokovic.ended_round], ['Roger Federer', 'Roland Garros', 2011, 'SF']);
  const women = await call('leaders', { tour: 'wta', stat: 'win_streak', limit: 3 });
  assert.deepEqual(women.data.leaders.map(x => [x.name, x.value]), [['Martina Navratilova', 74], ['Steffi Graf', 66], ['Martina Navratilova', 58]]);
  const clay = await call('leaders', { tour: 'atp', stat: 'win_streak', surface: 'Clay', limit: 1 });
  assert.deepEqual([names(clay)[0], clay.data.leaders[0].value], ['Rafael Nadal', 81]);
  assert.ok(clay.data.coverage_notes.some(x => /a loss elsewhere does not end a run/.test(x)));
});

test('leaders: every percentage has a bar, the default or the one asked for, and lists each player once', { skip }, async () => {
  const def = await call('leaders', { tour: 'atp', stat: 'tiebreak_win_pct', limit: 100 });
  assert.ok(def.data.min_sample >= 100 && def.data.leaders.every(x => x.sample >= def.data.min_sample));
  assert.match(def.text, new RegExp(`at least ${def.data.min_sample} tie-breaks \\(a quarter of the most`));
  const own = await call('leaders', { tour: 'atp', stat: 'tiebreak_win_pct', min_sample: 100, limit: 100 });
  assert.equal(own.data.min_sample, 100);
  assert.equal(new Set(own.data.leaders.map(x => x.player_id)).size, own.data.leaders.length, 'each player once');
  assert.ok(own.data.qualified > def.data.qualified && own.data.qualified < 1000, `${own.data.qualified} players`);
  const low = await call('leaders', { tour: 'atp', stat: 'hold_pct', lowest_first: true, limit: 2 });
  const high = await call('leaders', { tour: 'atp', stat: 'hold_pct', limit: 2 });
  assert.ok(low.data.leaders[0].value <= low.data.leaders[1].value && low.data.leaders[1].value < high.data.leaders[1].value);
  const spain = await call('leaders', { tour: 'atp', stat: 'titles', country: 'esp', active_only: true, limit: 1 });
  assert.equal(names(spain)[0], 'Carlos Alcaraz');
});

test('leaders: a statistic never recorded gives an empty list that says so; what does not apply is refused', { skip }, async () => {
  const r = await call('leaders', { tour: 'wta', stat: 'hold_pct', year: 1995 });
  assert.deepEqual(r.data.leaders, []);
  assert.ok(r.data.coverage_notes.some(x => /empty for that reason, not because the numbers are zero/.test(x)));
  const all = await call('leaders', { tour: 'atp', stat: 'aces', limit: 1 });
  assert.ok(all.data.coverage_notes.some(x => /Players from before then are missing/.test(x)));
  for (const args of [{ stat: 'titles', opponent_rank_max: 10 }, { stat: 'titles', category: ['team'] }, { stat: 'aces', lowest_first: true }]) {
    assert.equal((await call('leaders', { tour: 'atp', ...args })).isError, true, JSON.stringify(args));
  }
});

// ── pressure ──

const situation = (r, s) => r.data.situations.find(x => x.situation === s);

test('pressure: Nishikori is exceptional in deciding sets, Djokovic in tie-breaks is not beyond his level', { skip }, async () => {
  const n = await call('pressure', { player: 'Nishikori' });
  const d = situation(n, 'deciding_sets');
  assert.deepEqual([d.won, d.lost, d.verdict], [withTml ? 159 : 158, 60, 'above']);
  assert.ok(d.difference > 1.5 * d.luck_margin);
  // The same count as player_matches gives, and figures that add up.
  const m = await call('player_matches', { player: 'Nishikori', limit: 1 });
  assert.deepEqual(m.data.deciding_sets, { won: d.won, lost: d.lost });
  assert.deepEqual([n.data.level.wins, n.data.level.losses], [m.data.wins, m.data.losses]);
  for (const s of n.data.situations) assert.ok(Math.abs(s.pct - s.expected_pct - s.difference) < 0.051, s.label);
  assert.equal(situation(n, 'after_two_sets_down').verdict, 'too_few');
  assert.equal(situation(n, 'after_losing_first_set').total + situation(n, 'after_winning_first_set').total <= 682, true);
  const j = await call('pressure', { player: 'Djokovic', situation: 'tiebreaks' });
  assert.equal(j.data.situations.length, 1);
  assert.deepEqual([j.data.situations[0].won, j.data.situations[0].lost, j.data.situations[0].verdict], [...(withTml ? [358, 192] : [350, 188]), 'within_luck']);
  assert.match(j.text, /expected 6\d(\.\d)?%.*within luck/);
});

test('pressure: the yardstick is fair (a whole tour centres on zero, spread close to luck)', { skip }, async () => {
  for (const tour of ['atp', 'wta']) {
    for (const s of ['tiebreaks', 'deciding_sets', 'after_losing_first_set', 'after_winning_first_set', 'finals', 'break_points_saved', 'break_points_converted']) {
      const { tour_list: t } = (await call('pressure', { tour, situation: s, limit: 1, ...(s === 'finals' && { min_sample: 20 }) })).data;
      assert.ok(t.qualified > 75, `${tour} ${s}: ${t.qualified} players`);
      assert.ok(Math.abs(t.centre) < 0.15, `${tour} ${s}: centre ${t.centre}`);
      assert.ok(t.spread_vs_luck > 0.85 && t.spread_vs_luck < 1.25, `${tour} ${s}: spread ${t.spread_vs_luck}`);
    }
  }
});

test('pressure: lists count each player once, say what luck gives, and refuse what cannot be judged', { skip }, async () => {
  const r = await call('pressure', { tour: 'atp', situation: 'deciding_sets', min_sample: 60, limit: 100 });
  assert.equal(names({ data: r.data.tour_list })[0], 'Kei Nishikori');
  assert.equal(new Set(r.data.tour_list.leaders.map(x => x.player_id)).size, 100);
  assert.ok(r.data.tour_list.qualified < 1000);
  assert.match(r.text, /chance alone would put about/);
  const evert = await call('pressure', { player: 'Chris Evert' });
  assert.equal(situation(evert, 'break_points_saved'), undefined);
  assert.ok(evert.data.coverage_notes.some(x => /not recorded, not zero/.test(x)));
  assert.equal((await call('pressure', { tour: 'atp' })).isError, true);
  assert.equal((await call('pressure', { situation: 'finals' })).isError, true);
  assert.equal((await call('pressure', { tour: 'wta', situation: 'after_two_sets_down' })).isError, true);
});

test('pressure: finals allow for finalists who beat their Elo too; Federer is within luck there, not below', { skip }, async () => {
  const f = await call('pressure', { player: 'Roger Federer', situation: 'finals' });
  const [x] = f.data.situations;
  assert.deepEqual([x.won, x.lost, x.verdict], [103, 53, 'within_luck']);
});

test('TennisMyLife matches: marked as such, found by id, and rank filters name what they miss', { skip }, async t => {
  if (!withTml) return t.skip('this database has Tennis Abstract data only');
  const cov = await call('data_coverage', {});
  assert.match(cov.text, /Later matches from TennisMyLife \(https:\/\/stats\.tennismylife\.org\)/);
  assert.match(cov.text, /not to be passed on/);
  const add = cov.data.dataset.tennismylife;
  const { rows: [n] } = (await call('run_sql', { sql: `SELECT count(*) FILTER (tour = 'atp') AS atp, count(*) FILTER (tour = 'wta') AS wta,
    count(*) FILTER (tourney_date <= '2026-05-25') AS early, count(DISTINCT (tour, winner_id, loser_id, round, event_id, year)) AS once, count(*) AS n
    FROM matches WHERE source = 'tennismylife'` })).data;
  assert.deepEqual([n.atp, n.wta, n.early, n.once], [add.matches.atp, add.matches.wta, 0, n.n]);
  // Every title in the data belongs to one player, and every added event has a champion.
  const { rows: [x] } = (await call('run_sql', { sql: "SELECT count(*) AS n, count(champion_id) AS c FROM tournaments WHERE tourney_date > '2026-05-25' AND category NOT IN ('team', 'other')" })).data;
  assert.equal(x.n, x.c);
  const fresh = (await call('run_sql', { sql: "SELECT player_id, name FROM players WHERE player_id LIKE '%:tml-%' ORDER BY matches DESC, player_id LIMIT 1" })).data.rows[0];
  const p = await call('player_profile', { player: fresh.player_id });
  assert.equal(p.data.player.name, fresh.name);
  if (add.ranks_dropped.includes('WTA Wimbledon 2026')) {
    const top = await call('player_matches', { player: 'Noskova', year: 2026, opponent_rank_max: 10 });
    assert.ok(top.data.coverage_notes.some(s => /includes all of WTA Wimbledon 2026/.test(s)));
    const men = await call('player_matches', { player: 'Sinner', year: 2026, opponent_rank_max: 10 });
    assert.ok(!men.data.coverage_notes.some(s => /no rank on record/.test(s)));
  }
});
