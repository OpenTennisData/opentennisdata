import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { MIN_POINTS } from './plausible.js';

// The third source: the Match Charting Project of Tennis Abstract, for how
// players play. Volunteers watch finished matches and write down every shot;
// the project publishes totals per match. They say what serve statistics
// cannot: how long the points were, where the serves went, how often a player
// came to the net.
//
// Nothing here downloads it. Whoever wants it gets the files from the
// project's own page and passes the folder to `sync --charting`. The license
// is that of the Tennis Abstract data: CC BY-NC-SA 4.0.
//
// Three things the build takes care of:
//   - a chart is tied to a match in the database by its two players, the
//     event, the round and the date, and is left out if that match is not here
//     (mostly Challenger, ITF, junior and exhibition matches);
//   - a chart that misses part of the match (old recordings often do) is left
//     out: its serve points must agree with the match's own statistics, or
//     without those be enough for the score;
//   - break, game and deuce points are not taken over. Doing better on them
//     than on other points does not repeat from one half of a player's matches
//     to the other, so there is no style in it.

/** Where the files are, with the terms they come under. */
export const CHARTING_PAGE = 'https://github.com/JeffSackmann/tennis_MatchChartingProject';

const PARTS = { Overview: ['serve_pts', 'winners', 'unforced'], Rally: ['server', 'pl1_won'], ServeDirection: ['deuce_wide', 'ad_t'], NetPoints: ['net_pts', 'pts_won'] } as const;
type Part = keyof typeof PARTS;
const NAMES = Object.keys(PARTS) as Part[];
const FILE = new RegExp(`^charting-(m|w)-stats-(${NAMES.join('|')})\\.csv$`);
const fileName = (g: string, part: Part) => `charting-${g}-stats-${part}.csv`;

/** The files the build reads, for messages and docs. */
export const CHARTING_FILES = ['m', 'w'].flatMap(g => NAMES.map(p => fileName(g, p)));

/**
 * Copies the charting files the user downloaded from `folder` into `dest`.
 * Anything else in the folder is left alone. A tour needs all four of its files.
 */
export function addCharting(folder: string, dest: string): string[] {
  const names = existsSync(folder) && statSync(folder).isDirectory() ? readdirSync(folder).filter(f => FILE.test(f)).sort() : null;
  if (!names) throw new Error(`Not a folder: ${folder}`);
  if (!names.length) throw new Error(`No charting files in ${folder}. Expected ${CHARTING_FILES.join(', ')}, with the names they have at ${CHARTING_PAGE}.`);
  for (const g of ['m', 'w']) {
    const missing = NAMES.map(p => fileName(g, p)).filter(f => !names.includes(f));
    if (missing.length && missing.length < NAMES.length) throw new Error(`${folder} has some of the ${g === 'm' ? 'men' : 'women'}'s charting files, but not ${missing.join(', ')}.`);
  }
  for (const name of names) {
    const header = (readFileSync(join(folder, name), 'utf8').slice(0, 2000).split('\n')[0] ?? '').trim().split(',');
    const part = name.match(FILE)![2] as Part;
    if (!['match_id', ...PARTS[part]].every(c => header.includes(c))) {
      throw new Error(`${join(folder, name)} is not a Match Charting Project file. Download it again from ${CHARTING_PAGE}, and do not open and save it in another program first.`);
    }
  }
  mkdirSync(dest, { recursive: true });
  for (const name of names) copyFileSync(join(folder, name), join(dest, name));
  return names;
}

export interface ChartingFile { tour: 'atp' | 'wta'; part: Part; path: string }

/** The files found in `dir`. */
export function chartingFiles(dir: string): ChartingFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => FILE.test(f)).sort().map(name => {
    const m = name.match(FILE)!;
    return { tour: m[1] === 'm' ? 'atp' : 'wta', part: m[2] as Part, path: join(dir, name) };
  });
}

export interface Charted {
  /** Matches with a chart in use, by tour. */
  matches: Record<string, number>;
  first: Record<string, string>;
  last: Record<string, string>;
  /** Charts not used, and why. */
  not_in_database: number;
  second_chart: number;
  incomplete: number;
}

const RALLIES = { '1-3': 'rally_1_3', '4-6': 'rally_4_6', '7-9': 'rally_7_9', '10': 'rally_10_plus' } as const;
const DIRECTIONS = { deuce_wide: 'deuce_wide', deuce_middle: 'deuce_body', deuce_t: 'deuce_t', ad_wide: 'ad_wide', ad_middle: 'ad_body', ad_t: 'ad_t' } as const;

const COUNTS = [
  'points', 'points_won', 'serve_points', 'aces', 'double_faults',
  ...Object.values(RALLIES).flatMap(r => [r, `${r}_won`]),
  'net_points', 'net_points_won', 'winners', 'forehand_winners', 'backhand_winners', 'unforced_errors', 'forehand_errors', 'backhand_errors',
  ...Object.values(DIRECTIONS).map(d => `serve1_${d}`),
];

/** charted_matches: one row per player per charted match. There, but empty, without charting files. */
const TABLE = `CREATE TABLE charted_matches (match_id VARCHAR, player_id VARCHAR, opponent_id VARCHAR, tour VARCHAR, played_on DATE,
  ${COUNTS.map(x => `${x} INTEGER`).join(', ')})`;

const NORM = (x: string) => `trim(regexp_replace(lower(strip_accents(${x})), '[^a-z0-9]+', ' ', 'g'))`;
// Words that many events share, and so say nothing about which one it is.
const COMMON = ['masters', 'open', 'cup', 'the', 'tour', 'finals', 'final', 'world', 'group', 'international', 'championships', 'classic'];
const WORDS = (x: string) => `list_filter(string_split(${NORM(x)}, ' '), lambda w: len(w) >= 3 AND w NOT IN (${COMMON.map(w => `'${w}'`).join(', ')}))`;

/**
 * Builds charted_matches. Run once `matches` is complete, with its events
 * linked and its impossible statistics gone.
 */
export async function importCharting(c: DuckDBConnection, files: ChartingFile[], log: (line: string) => void): Promise<Charted | null> {
  await c.run(TABLE);
  if (!files.length) return null;
  const q = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const rows = async (sql: string) => (await c.runAndReadAll(sql)).getRowObjectsJson();
  const read = (part: Part) => files.filter(f => f.part === part).map(f => `
    SELECT ${q(f.tour)} AS tour, * FROM read_csv(${q(f.path)}, delim=',', header=true, quote='"', escape='"', all_varchar=true, null_padding=true, strict_mode=false)`)
    .join(' UNION ALL BY NAME ');
  const int = (x: string) => `TRY_CAST(${x} AS INT)`;

  // Everything about a chart is in its id: '20190216-M-Rotterdam-SF-Gael_Monfils-Daniil_Medvedev'
  // (the event can hold a hyphen of its own). Some charts are in the files twice: the fuller one counts.
  await c.run(`CREATE TEMP TABLE chart_players AS
    SELECT tour, match_id AS chart, player, ${int('serve_pts')} + ${int('return_pts')} AS points,
           ${int('first_won')} + ${int('second_won')} + ${int('return_pts_won')} AS points_won, ${int('serve_pts')} AS serve_points,
           ${int('aces')} AS aces, ${int('dfs')} AS double_faults, ${int('winners')} AS winners, ${int('winners_fh')} AS forehand_winners, ${int('winners_bh')} AS backhand_winners,
           ${int('unforced')} AS unforced_errors, ${int('unforced_fh')} AS forehand_errors, ${int('unforced_bh')} AS backhand_errors
    FROM (${read('Overview')}) WHERE "set" = 'Total' AND ${int('serve_pts')} > 0 AND ${int('return_pts')} > 0
    QUALIFY row_number() OVER (PARTITION BY tour, match_id, player ORDER BY ${int('serve_pts')} + ${int('return_pts')} DESC) = 1`);
  await c.run(`CREATE TEMP TABLE charts AS
    WITH x AS (
      SELECT tour, chart, regexp_extract(chart, '^([0-9]{8})-[MW]-(.*)-([A-Za-z0-9]+)-[^-]+-[^-]+$', ['day', 'event', 'round']) AS id,
             list_sort(list(${NORM('player')})) AS pair
      FROM chart_players GROUP BY tour, chart HAVING count(*) = 2
    )
    SELECT tour, chart, pair, TRY_STRPTIME(id.day, '%Y%m%d')::DATE AS played_on, replace(id.event, '_', ' ') AS event, upper(id.round) AS round FROM x`);

  // The match a chart shows. The same two players can meet twice within weeks,
  // so the event's name counts first, then the round, then the date.
  await c.run(`CREATE TEMP TABLE chart_links AS
    WITH m AS (
      SELECT match_id, tour, round, tourney_date, list_sort([${NORM('winner_name')}, ${NORM('loser_name')}]) AS pair,
             list_concat(${WORDS('tourney_name')}, ${WORDS('event_name')}) AS words, [${NORM('tourney_name')}, ${NORM('event_name')}] AS names
      FROM matches WHERE outcome <> 'walkover'
    ),
    cand AS (
      SELECT charts.tour, chart, m.match_id, charts.played_on, m.round = charts.round AS same_round, charts.played_on - m.tourney_date AS days,
             list_contains(names, ${NORM('event')}) OR len(list_intersect(${WORDS('event')}, words)) > 0 AS named
      FROM charts JOIN m ON m.tour = charts.tour AND m.pair = charts.pair AND charts.played_on - m.tourney_date BETWEEN -4 AND 24
    ),
    one AS (
      SELECT *, 2 * named::INT + same_round::INT AS score FROM cand
      WHERE (named AND (same_round OR days BETWEEN -4 AND 15)) OR (same_round AND days BETWEEN -4 AND 9)
      QUALIFY row_number() OVER (PARTITION BY tour, chart ORDER BY named DESC, same_round DESC, abs(days), match_id) = 1
    )
    SELECT * FROM one`);

  const agree = (chart: string, own: string) => `abs(${chart} - ${own}) <= greatest(3, 0.1 * ${own})`;
  await c.run(`CREATE TEMP TABLE chart_sides AS
    SELECT l.tour, l.chart, l.match_id, l.played_on, p.player, p.serve_points, p.points,
           CASE WHEN ${NORM('m.winner_name')} = ${NORM('p.player')} THEN m.winner_id ELSE m.loser_id END AS player_id,
           CASE WHEN ${NORM('m.winner_name')} = ${NORM('p.player')} THEN m.loser_id ELSE m.winner_id END AS opponent_id,
           CASE WHEN NOT m.has_stats THEN p.points >= ${MIN_POINTS}
                WHEN ${NORM('m.winner_name')} = ${NORM('p.player')} THEN ${agree('p.serve_points', 'm.w_svpt')}
                ELSE ${agree('p.serve_points', 'm.l_svpt')} END AS whole
    FROM chart_links l JOIN chart_players p ON p.tour = l.tour AND p.chart = l.chart JOIN matches m ON m.match_id = l.match_id`);
  await c.run(`CREATE TEMP TABLE whole_charts AS SELECT chart, tour, match_id FROM chart_sides GROUP BY ALL HAVING bool_and(whole) AND count(DISTINCT player_id) = 2`);
  // One chart a match, chosen among the whole ones: a chart that stops early must not push out one that does not.
  await c.run(`CREATE TEMP TABLE charts_used AS SELECT w.* FROM whole_charts w JOIN chart_links l USING (tour, chart, match_id)
    QUALIFY row_number() OVER (PARTITION BY w.match_id ORDER BY l.score DESC, abs(l.days), w.chart) = 1`);

  // Rally rows are from the side of the player named as server, whoever served.
  const rally = Object.entries(RALLIES).map(([row, name]) => {
    const at = `replace(r."row", '+', '') = '${row}'`;
    return `coalesce(max(${int('pts')}) FILTER (WHERE ${at}), 0) AS ${name},
            coalesce(max(CASE WHEN r.server = u.player THEN ${int('pl1_won')} ELSE ${int('pl2_won')} END) FILTER (WHERE ${at}), 0) AS ${name}_won`;
  }).join(',\n');
  const net = (x: string) => `max(${int(x)}) FILTER (WHERE n.player = u.player)`;
  await c.run(`CREATE TEMP TABLE used AS SELECT s.*, p.* EXCLUDE (tour, chart, player, points, serve_points) FROM chart_sides s
    JOIN charts_used USING (tour, chart, match_id) JOIN chart_players p ON p.tour = s.tour AND p.chart = s.chart AND p.player = s.player`);
  await c.run(`INSERT INTO charted_matches BY NAME
    WITH r AS (
      SELECT u.match_id, u.player_id, ${rally} FROM used u JOIN (${read('Rally')}) r ON r.tour = u.tour AND r.match_id = u.chart AND u.player IN (r.server, r.returner)
      GROUP BY ALL
    ),
    n AS (
      -- A player who never came to the net can be missing from the file: zero, as long as the opponent is there.
      SELECT u.match_id, u.player_id, coalesce(${net('net_pts')}, 0) AS net_points, coalesce(${net('n.pts_won')}, 0) AS net_points_won
      FROM used u JOIN (${read('NetPoints')}) n ON n.tour = u.tour AND n.match_id = u.chart AND n."row" = 'NetPoints' GROUP BY ALL
    ),
    d AS (
      SELECT u.match_id, u.player_id, ${Object.entries(DIRECTIONS).map(([from, to]) => `max(${int(`d.${from}`)}) AS serve1_${to}`).join(', ')}
      FROM used u JOIN (${read('ServeDirection')}) d ON d.tour = u.tour AND d.match_id = u.chart AND d.player = u.player AND d."row" = '1' GROUP BY ALL
    )
    SELECT u.* EXCLUDE (chart, player, whole), r.* EXCLUDE (match_id, player_id), n.* EXCLUDE (match_id, player_id), d.* EXCLUDE (match_id, player_id)
    FROM used u LEFT JOIN r USING (match_id, player_id) LEFT JOIN n USING (match_id, player_id) LEFT JOIN d USING (match_id, player_id)
    ORDER BY u.tour, u.played_on, u.match_id, u.player_id`);

  const [left] = await rows(`SELECT (SELECT count(*) FROM charts) - (SELECT count(*) FROM chart_links) AS not_in_database,
    (SELECT count(*) FROM whole_charts) - (SELECT count(*) FROM charts_used) AS second_chart,
    (SELECT count(*) FROM chart_links) - (SELECT count(*) FROM whole_charts) AS incomplete`);
  const tours = await rows(`SELECT tour, count(DISTINCT match_id) AS n, min(played_on)::VARCHAR AS first, max(played_on)::VARCHAR AS last FROM charted_matches GROUP BY tour ORDER BY tour`);
  const by = <T>(f: (r: Record<string, unknown>) => T) => Object.fromEntries(tours.map(r => [String(r['tour']), f(r)]));
  const res: Charted = {
    matches: by(r => Number(r['n'])), first: by(r => String(r['first'])), last: by(r => String(r['last'])),
    not_in_database: Number(left!['not_in_database']), second_chart: Number(left!['second_chart']), incomplete: Number(left!['incomplete']),
  };
  log(`  charted matches: ${tours.map(r => `${r['n']} ${String(r['tour']).toUpperCase()}`).join(', ') || 'none'}; not used: `
    + `${res.not_in_database} of matches not in the database, ${res.incomplete} incomplete, ${res.second_chart} second charts`);
  for (const t of ['chart_players', 'charts', 'chart_links', 'chart_sides', 'whole_charts', 'charts_used', 'used']) await c.run(`DROP TABLE ${t}`);
  return res;
}
