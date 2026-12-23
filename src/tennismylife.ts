import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';

// The second source: TennisMyLife (https://stats.tennismylife.org), for what
// the Tennis Abstract archive lacks. Nothing here downloads it: whoever wants
// it gets the season files from TennisMyLife's own page, under the terms
// there, and passes the folder to `sync --tennismylife`. The files are not to
// be passed on, so nothing in this repository or its releases holds them, and
// `release` refuses a database built with them. The hosted server uses them
// with the author's permission, and credits TennisMyLife.
//
// Tennis Abstract stays the base. TennisMyLife only
//   1. adds events that start after the base's last tour-level event and share
//      no match with it, and
//   2. fills in serve statistics and match length where the base has none.
// Where both have a value the base's is kept.
//
// Its files use the same columns, with these differences:
//   - men's player ids are ATP codes; women's are mostly the base's ids, but
//     not always the same person: players are matched on name and birth date;
//   - a men's tourney_date is the day of the match, not the event's start;
//   - levels are 250 / 500 / 1000, not A, or I / P / PM.

export const TENNISMYLIFE = 'https://stats.tennismylife.org';
/** Where the season files are, with the terms they come under. */
export const TENNISMYLIFE_PAGE = `${TENNISMYLIFE}/tennis-match-database`;
/** The first season taken from TennisMyLife. Its older files hold nothing the base lacks. */
export const TENNISMYLIFE_FROM = 2026;

const FILE = /^(\d{4})(_wta)?\.csv$/;
const wanted = (name: string) => Number(name.match(FILE)?.[1] ?? 0) >= TENNISMYLIFE_FROM;

const looksRight = (text: string) => {
  const header = text.slice(0, 2000).split('\n')[0] ?? '';
  return ['tourney_id', 'tourney_date', 'winner_id', 'loser_id', 'score', 'w_svpt'].every(c => header.split(',').includes(c));
};

/**
 * Copies the season files the user downloaded from `folder` into `dest`.
 * Anything else in the folder is left alone. Stops if a season file is not
 * what it should be, or if there is none.
 */
export function addTennisMyLife(folder: string, dest: string): string[] {
  const names = existsSync(folder) && statSync(folder).isDirectory() ? readdirSync(folder).filter(wanted).sort() : null;
  if (!names) throw new Error(`Not a folder: ${folder}`);
  if (!names.length) {
    throw new Error(`No TennisMyLife season files in ${folder}. Expected ${TENNISMYLIFE_FROM}.csv and ${TENNISMYLIFE_FROM}_wta.csv, `
      + `with the names they have at ${TENNISMYLIFE_PAGE}.`);
  }
  for (const name of names) {
    if (!looksRight(readFileSync(join(folder, name), 'utf8'))) {
      throw new Error(`${join(folder, name)} is not a TennisMyLife match file. Download it again from ${TENNISMYLIFE_PAGE}, and do not open and save it in another program first.`);
    }
  }
  mkdirSync(dest, { recursive: true });
  for (const name of names) copyFileSync(join(folder, name), join(dest, name));
  return names;
}

/** The files found in `dir`, by tour. */
export function tennisMyLifeFiles(dir: string): { tour: string; year: number; path: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(wanted).sort().map(name => {
    const m = name.match(FILE)!;
    return { tour: m[2] ? 'wta' : 'atp', year: Number(m[1]), path: join(dir, name) };
  });
}

const STATS = ['w', 'l'].flatMap(s => ['ace', 'df', 'svpt', '1stIn', '1stWon', '2ndWon', 'SvGms', 'bpSaved', 'bpFaced'].map(c => `${s}_${c}`));

// Their level codes -> the base's.
const LEVEL = `CASE
  WHEN tourney_level IN ('G', 'F', 'D', 'O') THEN tourney_level
  WHEN tour = 'atp' AND tourney_level IN ('M', 'A') THEN tourney_level
  WHEN tour = 'atp' AND tourney_level IN ('250', '500') THEN 'A'
  WHEN tour = 'atp' AND tourney_level = '1000' THEN 'M'
  WHEN tour = 'wta' AND tourney_level = '1000' THEN 'PM'
  WHEN tour = 'wta' AND tourney_level = '500' THEN 'P'
  WHEN tour = 'wta' AND tourney_level = '250' THEN 'I' END`;

// Service games a finished score implies: every game but the tiebreaks. NULL
// for a match that was cut short.
const GAMES = (score: string) => `CASE WHEN ${score} IS NULL OR regexp_matches(upper(${score}), '[A-Z]') THEN NULL ELSE
  list_sum([TRY_CAST(regexp_extract(x, '^([0-9]+)-', 1) AS INT) + TRY_CAST(regexp_extract(x, '^[0-9]+-([0-9]+)', 1) AS INT)
            - CASE WHEN regexp_matches(x, '^(7-6|6-7)') THEN 1 ELSE 0 END
            FOR x IN string_split(${score}, ' ') IF regexp_matches(x, '^[0-9]+-[0-9]+')]) END`;

// Events whose ranks are known to be wrong in the files, found by hand. Each
// entry holds the value that proves it, so it stops applying by itself once
// the file is corrected.
const WRONG_RANKS = [
  // Ranks from after the tournament: Noskova has 3,598 points at Bad Homburg
  // the week before, and 5,016 here, which already counts her title.
  { tour: 'wta', tourney_id: '2026-904', event: 'Wimbledon 2026', name: 'Linda Noskova', points: 5016 },
];

export interface Imported {
  matches: Record<string, number>;
  first: Record<string, string>;
  stats_filled: number;
  minutes_filled: number;
  new_players: number;
  service_games_dropped: number;
  /** Events added without ranks, because the file's are from another week. */
  ranks_dropped: string[];
}

/**
 * Adds TennisMyLife's rows to the build's raw_matches and raw_players (both in
 * the base's column layout, all text). Every step after it treats them like
 * any other row; `source` and `stats_source` say which rows are theirs.
 */
export async function importTennisMyLife(c: DuckDBConnection, files: { tour: string; year: number; path: string }[],
  log: (line: string) => void): Promise<Imported> {
  const rows = async (sql: string) => (await c.runAndReadAll(sql)).getRowObjectsJson();
  const q = (s: string) => `'${s.replaceAll("'", "''")}'`;

  await c.run(`CREATE TEMP TABLE tml_read AS ${files.map(f => `
    SELECT ${q(f.tour)} AS tour, ${f.year} AS file_year, * REPLACE (upper(trim(winner_id)) AS winner_id, upper(trim(loser_id)) AS loser_id)
    FROM read_csv(${q(f.path)}, delim=',', header=true, quote='"', escape='"', all_varchar=true, null_padding=true, strict_mode=false)`)
    .join(' UNION ALL BY NAME ')}`);
  await c.run(`CREATE TEMP TABLE tml AS
    SELECT *,
           min(TRY_STRPTIME(tourney_date, '%Y%m%d')::DATE) OVER (PARTITION BY tour, tourney_id) AS starts
    FROM (SELECT *, ${LEVEL} AS level FROM tml_read)
    WHERE level IS NOT NULL AND regexp_matches(winner_id, '^[A-Z0-9]+$') AND regexp_matches(loser_id, '^[A-Z0-9]+$')
      AND winner_id <> loser_id AND TRY_STRPTIME(tourney_date, '%Y%m%d') IS NOT NULL
    QUALIFY row_number() OVER (PARTITION BY tour, tourney_id, round, winner_id, loser_id ORDER BY tourney_date, match_num) = 1`);

  await matchPlayers(c);

  // 1. Fill in the base's matches. The same two players, the same round, and
  //    events that start in the same week.
  await c.run(`CREATE TEMP TABLE tml_pairs AS
    SELECT b.rowid AS base, t.* FROM raw_matches b
    JOIN tml_ids w ON w.tour = b.tour AND w.new_id = trim(b.winner_id)
    JOIN tml_ids l ON l.tour = b.tour AND l.new_id = trim(b.loser_id)
    JOIN tml t ON t.tour = b.tour AND t.winner_id = w.id AND t.loser_id = l.id AND upper(trim(t.round)) = upper(trim(b.round))
    WHERE b.file_kind = '' AND b.file_year = t.file_year
      AND abs(t.starts - TRY_STRPTIME(b.tourney_date, '%Y%m%d')::DATE) <= 6
    QUALIFY row_number() OVER (PARTITION BY b.rowid ORDER BY abs(t.starts - TRY_STRPTIME(b.tourney_date, '%Y%m%d')::DATE)) = 1`);
  const none = (p: string, cols: string[]) => cols.map(x => `nullif(trim(${p}.${x}), '') IS NULL`).join(' AND ');
  const all = (p: string, cols: string[]) => cols.map(x => `TRY_CAST(${p}.${x} AS INT) IS NOT NULL`).join(' AND ');
  const fillStats = `${none('raw_matches', STATS)} AND ${all('p', STATS)} AND TRY_CAST(p.w_svpt AS INT) > 0 AND TRY_CAST(p.l_svpt AS INT) > 0`;
  const statsFilled = Number((await rows(`SELECT count(*) AS n FROM raw_matches JOIN tml_pairs p ON p.base = raw_matches.rowid WHERE ${fillStats}`))[0]!['n']);
  await c.run(`UPDATE raw_matches SET ${STATS.map(x => `"${x}" = p."${x}"`).join(', ')}, stats_source = 'tennismylife'
    FROM tml_pairs p WHERE p.base = raw_matches.rowid AND ${fillStats}`);
  const fillMinutes = `${none('raw_matches', ['minutes'])} AND TRY_CAST(p.minutes AS INT) > 0`;
  const minutesFilled = Number((await rows(`SELECT count(*) AS n FROM raw_matches JOIN tml_pairs p ON p.base = raw_matches.rowid WHERE ${fillMinutes}`))[0]!['n']);
  await c.run(`UPDATE raw_matches SET minutes = p.minutes FROM tml_pairs p WHERE p.base = raw_matches.rowid AND ${fillMinutes}`);

  // 2. Add the events that start after the base's last one. Names, country
  //    and hand come from the base's player file where it has the player, and
  //    the event's name from its last edition there when only the spelling
  //    differs ("Shanghai", "Shanghai Masters").
  await c.run(`CREATE TEMP TABLE tml_event_names AS
    WITH code AS (SELECT DISTINCT tour, file_year, tourney_id, trim(tourney_name) AS name, starts, ${CODE('tourney_id')} AS code FROM tml),
    base AS (
      SELECT tour, ${CODE('tourney_id')} AS code, max(file_year) AS year,
             arg_max(trim(tourney_name), tourney_date) AS name
      FROM raw_matches WHERE file_kind = '' AND tourney_level <> 'D' GROUP BY ALL
    )
    SELECT code.tour, code.tourney_id, any_value(base.name) AS name FROM code JOIN base USING (tour, code)
    WHERE code.file_year - base.year <= 3
      AND (${NORM('code.name')} = ${NORM('base.name')} OR ${NORM('code.name')} || ' masters' = ${NORM('base.name')})
    GROUP BY ALL`);
  const side = (s: 'winner' | 'loser', p: 'w' | 'l') => `
    ${p}.new_id AS ${s}_id, coalesce(${p}.base_name, trim(t.${s}_name)) AS ${s}_name,
    regexp_replace(trim(t.${s}_seed), '\\.0$', '') AS ${s}_seed, t.${s}_entry,
    coalesce(${p}.base_hand, t.${s}_hand) AS ${s}_hand, coalesce(t.${s}_ht, ${p}.base_ht) AS ${s}_ht,
    coalesce(${p}.base_ioc, t.${s}_ioc) AS ${s}_ioc, t.${s}_age, t.${s}_rank, t.${s}_rank_points`;
  // A deciding match tiebreak is written "10-7" in places: with brackets it
  // is not read as a set of 17 games.
  const score = `regexp_replace(trim(t.score), ' (1[0-9]-[0-9]+|[0-9]-1[0-9])$', ' [\\1]')`;
  await c.run(`CREATE TEMP TABLE tml_new AS
    WITH last AS (
      SELECT tour, max(TRY_STRPTIME(tourney_date, '%Y%m%d')::DATE) AS d FROM raw_matches WHERE file_kind = '' GROUP BY tour
    ),
    m AS (
      SELECT t.tour, '' AS file_kind, t.file_year, t.tourney_id, coalesce(e.name, trim(t.tourney_name)) AS tourney_name,
        t.surface, regexp_replace(t.draw_size, '\\.0$', '') AS draw_size, t.level AS tourney_level,
        strftime(t.starts, '%Y%m%d') AS tourney_date, t.match_num, ${side('winner', 'w')}, ${side('loser', 'l')},
        ${score} AS score, t.best_of, coalesce(nullif(trim(t.round), ''), CASE WHEN t.level = 'D' THEN 'RR' END) AS round,
        t.minutes, ${STATS.map(x => `t."${x}"`).join(', ')}, ${GAMES(score)} AS games,
        'tennismylife' AS source, CASE WHEN TRY_CAST(t.w_svpt AS INT) > 0 THEN 'tennismylife' END AS stats_source
      FROM tml t JOIN last ON last.tour = t.tour AND t.starts > last.d
      JOIN tml_ids w ON w.tour = t.tour AND w.id = t.winner_id
      JOIN tml_ids l ON l.tour = t.tour AND l.id = t.loser_id
      LEFT JOIN tml_event_names e ON e.tour = t.tour AND e.tourney_id = t.tourney_id
      WHERE w.new_id <> l.new_id
        -- An event the base has under a slightly earlier date is not a new one.
        AND NOT EXISTS (SELECT 1 FROM tml_pairs p WHERE p.tour = t.tour AND p.tourney_id = t.tourney_id)
    )
    -- Service games that do not add up to the score (some team ties count only
    -- the games held) would give impossible hold rates: left empty instead.
    SELECT * EXCLUDE (games) REPLACE (CASE WHEN bad THEN NULL ELSE "w_SvGms" END AS "w_SvGms", CASE WHEN bad THEN NULL ELSE "l_SvGms" END AS "l_SvGms")
    FROM (SELECT *, coalesce(TRY_CAST("w_SvGms" AS INT) + TRY_CAST("l_SvGms" AS INT) <> games, false) AS bad FROM m)`);
  const ranksDropped: string[] = [];
  for (const w of WRONG_RANKS) {
    const at = `tour = ${q(w.tour)} AND trim(tourney_id) = ${q(w.tourney_id)}`;
    const [hit] = await rows(`SELECT count(*) AS n FROM tml_new WHERE ${at}
      AND ((winner_name = ${q(w.name)} AND TRY_CAST(winner_rank_points AS INT) = ${w.points}) OR (loser_name = ${q(w.name)} AND TRY_CAST(loser_rank_points AS INT) = ${w.points}))`);
    if (!Number(hit!['n'])) continue;
    await c.run(`UPDATE tml_new SET winner_rank = NULL, winner_rank_points = NULL, loser_rank = NULL, loser_rank_points = NULL WHERE ${at}`);
    ranksDropped.push(`${w.tour.toUpperCase()} ${w.event}`);
  }
  await c.run('INSERT INTO raw_matches BY NAME SELECT * EXCLUDE (bad) FROM tml_new');

  // 3. The players the base does not know, once each.
  await c.run(`INSERT INTO raw_players BY NAME
    SELECT i.tour, i.new_id AS player_id, string_split(any_value(i.name ORDER BY i.n DESC), ' ')[1] AS name_first,
           array_to_string(string_split(any_value(i.name ORDER BY i.n DESC), ' ')[2:], ' ') AS name_last,
           any_value(i.hand ORDER BY i.n DESC) AS hand, any_value(i.ioc ORDER BY i.n DESC) AS ioc,
           any_value(i.ht ORDER BY i.n DESC) AS height
    FROM tml_ids i WHERE i.new_id LIKE 'tml-%'
      AND EXISTS (SELECT 1 FROM tml_new m WHERE m.tour = i.tour AND i.new_id IN (m.winner_id, m.loser_id))
    GROUP BY i.tour, i.new_id`);

  const added = await rows(`SELECT tour, count(*) AS n, min(tourney_date) AS first, count(*) FILTER (WHERE bad) AS bad FROM tml_new GROUP BY tour ORDER BY tour`);
  const [np] = await rows(`SELECT count(*) AS n FROM raw_players WHERE player_id LIKE 'tml-%'`);
  const day = (s: unknown) => String(s).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const out: Imported = {
    matches: Object.fromEntries(added.map(r => [String(r['tour']), Number(r['n'])])),
    first: Object.fromEntries(added.map(r => [String(r['tour']), day(r['first'])])),
    stats_filled: statsFilled, minutes_filled: minutesFilled, new_players: Number(np!['n']),
    service_games_dropped: added.reduce((s, r) => s + Number(r['bad']), 0),
    ranks_dropped: ranksDropped,
  };
  log(`  TennisMyLife: ${added.map(r => `${r['n']} ${String(r['tour']).toUpperCase()} matches from ${day(r['first'])}`).join(', ') || 'no later matches'}; `
    + `serve statistics for ${statsFilled} earlier matches; ${out.new_players} players new to the base`);
  if (ranksDropped.length) log(`  TennisMyLife: ranks left out as wrong in the file: ${ranksDropped.join(', ')}`);
  for (const t of ['tml_read', 'tml', 'tml_people', 'tml_ids', 'tml_pairs', 'tml_event_names', 'tml_new']) await c.run(`DROP TABLE ${t}`);
  return out;
}

/**
 * Ranks at the added events come from the base's own weekly list where it has
 * one for that week (the list of the start date or the six days before it).
 * Run once `matches` and `rankings` exist.
 */
export async function ranksFromLists(c: DuckDBConnection) {
  await c.run(`CREATE TEMP TABLE tml_lists AS
    SELECT m.tour, m.tourney_id, max(r.ranking_date) AS list FROM (SELECT DISTINCT tour, tourney_id, tourney_date FROM matches WHERE source = 'tennismylife') m
    JOIN (SELECT DISTINCT tour, ranking_date FROM rankings) r ON r.tour = m.tour AND r.ranking_date BETWEEN m.tourney_date - 6 AND m.tourney_date
    GROUP BY ALL`);
  for (const s of ['winner', 'loser']) {
    await c.run(`UPDATE matches SET ${s}_rank = r."rank", ${s}_rank_points = r.points FROM tml_lists l JOIN rankings r ON r.tour = l.tour AND r.ranking_date = l.list
      WHERE matches.source = 'tennismylife' AND matches.tour = l.tour AND matches.tourney_id = l.tourney_id AND r.player_id = matches.${s}_id`);
  }
  await c.run('DROP TABLE tml_lists');
}

const NORM = (x: string) => `trim(regexp_replace(lower(strip_accents(${x})), '[^a-z0-9]+', ' ', 'g'))`;
// tourney_id without the year and leading zeros, as events.ts reads it.
const CODE = (x: string) => `ltrim(regexp_replace(trim(${x}), '^[0-9]{4}-', ''), '0')`;

/**
 * tml_ids: each of their player ids -> the base's id (new_id), or 'tml-<id>'
 * for a player the base does not have. Their files give an age, not a birth
 * date, which puts the birth date within a day or two. In order:
 *   1. the same name and birth date (two such records: the one with matches);
 *   2. the same id (women only) with the same name, or a like name and birth date;
 *   3. a like name, the same country and the same birth date;
 *   4. the same name and country, where the base has no birth date.
 * An id of theirs that names someone else in the base therefore never counts
 * on its own.
 */
async function matchPlayers(c: DuckDBConnection) {
  await c.run(`CREATE TEMP TABLE tml_people AS
    WITH a AS (
      ${(['winner', 'loser'] as const).map(s => `SELECT tour, ${s}_id AS id, trim(${s}_name) AS name, nullif(trim(${s}_ioc), '') AS ioc,
        nullif(nullif(trim(${s}_hand), 'U'), '') AS hand, nullif(trim(${s}_ht), '') AS ht,
        epoch(TRY_STRPTIME(tourney_date, '%Y%m%d')) - TRY_CAST(${s}_age AS DOUBLE) * 365.25 * 86400 AS born FROM tml`).join(' UNION ALL ')}
    )
    SELECT tour, id, mode(name) AS name, ${NORM('mode(name)')} AS nn, mode(ioc) AS ioc, mode(hand) AS hand, mode(ht) AS ht,
           to_timestamp(median(born))::DATE AS dob, count(*) AS n
    FROM a GROUP BY tour, id`);
  await c.run(`CREATE TEMP TABLE tml_base AS
    WITH m AS (
      SELECT tour, TRY_CAST(id AS INT) AS id, count(*) AS n FROM (
        SELECT tour, winner_id AS id FROM raw_matches WHERE file_kind = '' UNION ALL SELECT tour, loser_id FROM raw_matches WHERE file_kind = ''
      ) GROUP BY ALL
    )
    SELECT p.tour, TRY_CAST(p.player_id AS INT) AS id, trim(concat_ws(' ', trim(p.name_first), trim(p.name_last))) AS name,
           ${NORM(`concat_ws(' ', p.name_first, p.name_last)`)} AS nn, nullif(trim(p.ioc), '') AS ioc,
           nullif(nullif(trim(p.hand), 'U'), '') AS hand, nullif(trim(p.height), '') AS ht,
           TRY_STRPTIME(p.dob, '%Y%m%d')::DATE AS dob, coalesce(m.n, 0) AS n
    FROM raw_players p LEFT JOIN m ON m.tour = p.tour AND m.id = TRY_CAST(p.player_id AS INT)
    WHERE TRY_CAST(p.player_id AS INT) IS NOT NULL`);
  await c.run(`CREATE TEMP TABLE tml_ids AS
    WITH near AS (SELECT *, dob + unnest(range(-4, 5))::INT AS around FROM tml_base WHERE dob IS NOT NULL),
    cand AS (
      SELECT p.tour, p.id, b.id AS base_id FROM tml_people p JOIN tml_base b ON b.tour = p.tour AND b.nn = p.nn
      UNION SELECT p.tour, p.id, b.id FROM tml_people p JOIN tml_base b ON p.tour = 'wta' AND b.tour = 'wta' AND b.id = TRY_CAST(p.id AS INT)
      UNION SELECT p.tour, p.id, b.id FROM tml_people p JOIN near b ON b.tour = p.tour AND b.around = p.dob AND b.ioc = p.ioc
    ),
    scored AS (
      SELECT cand.*, b.n AS base_n, b.name AS base_name, b.hand AS base_hand, b.ioc AS base_ioc, b.ht AS base_ht, dd,
        CASE
          WHEN exact AND dd <= 31 THEN 1
          WHEN same_id AND (exact OR (alike AND dd <= 31)) THEN 2
          WHEN alike AND b.ioc = p.ioc AND dd <= 4 THEN 3
          WHEN exact AND b.ioc = p.ioc AND b.dob IS NULL THEN 4 END AS tier
      FROM cand JOIN tml_people p ON p.tour = cand.tour AND p.id = cand.id
      JOIN tml_base b ON b.tour = cand.tour AND b.id = cand.base_id,
      LATERAL (SELECT b.nn = p.nn AS exact, p.tour = 'wta' AND TRY_CAST(p.id AS INT) = b.id AS same_id, abs(b.dob - p.dob) AS dd,
        jaro_winkler_similarity(b.nn, p.nn) > 0.88
          OR len([x FOR x IN string_split(p.nn, ' ') IF len(x) >= 4 AND list_contains(string_split(b.nn, ' '), x)]) > 0 AS alike)
    ),
    best AS (
      SELECT * FROM scored WHERE tier IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY tour, id ORDER BY tier, base_n DESC, dd NULLS LAST, base_id) = 1
    ),
    -- One player under two of their ids is one new player here too.
    fresh AS (
      SELECT p.tour, p.id, first_value(p.id) OVER w AS main, abs(p.dob - first_value(p.dob) OVER w) AS dd
      FROM tml_people p ANTI JOIN best ON best.tour = p.tour AND best.id = p.id
      WINDOW w AS (PARTITION BY p.tour, p.nn ORDER BY p.n DESC, p.id)
    )
    SELECT p.*, best.tier, best.base_name, best.base_hand, best.base_ioc, best.base_ht,
           coalesce(best.base_id::VARCHAR, 'tml-' || lower(CASE WHEN coalesce(fresh.dd, 0) <= 31 THEN fresh.main ELSE p.id END)) AS new_id
    FROM tml_people p LEFT JOIN best ON best.tour = p.tour AND best.id = p.id LEFT JOIN fresh ON fresh.tour = p.tour AND fresh.id = p.id`);
  await c.run('DROP TABLE tml_base');
}
