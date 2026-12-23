import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { DuckDBConnection, DuckDBInstance } from '@duckdb/node-api';
import { ELO_PARAMS, buildElo, calibrateElo } from './elo.js';
import { type Edition, linkEvents } from './events.js';
import { type Imported, TENNISMYLIFE, TENNISMYLIFE_PAGE, importTennisMyLife, ranksFromLists, tennisMyLifeFiles } from './tennismylife.js';

// The pipeline: source CSVs -> one DuckDB file (and, with `exportRelease`,
// one Parquet file per table plus a manifest).
//
// The CSVs follow Jeff Sackmann's tennis_atp / tennis_wta layout:
//   {tour}_players.csv
//   {tour}_rankings_{70s,80s,…,current}.csv
//   {tour}_matches_{YYYY}.csv                 tour-level main draws (and Davis/BJK Cup)
//   atp_matches_qual_chall_{YYYY}.csv         tour-level qualifying + Challengers
//   atp_matches_futures_{YYYY}.csv            Futures / ITF M15–M25
//   wta_matches_qual_itf_{YYYY}.csv           tour-level qualifying + WTA 125 + ITF
//   atp_matches_amateur.csv                   pre-Open-era Slams and Davis Cup (1877–1967)
// Beside them, csv/tml/ may hold season files the user downloaded from
// TennisMyLife (`sync --tennismylife <folder>`), which add what came after the
// archive was taken (see tennismylife.ts).
// Doubles files are left out (different columns; ATP 2000–2020 only, and
// updates stopped in late 2020).
//
// Version 1 scope ('tour'): the {tour}_matches_{YYYY} files from 1968 on,
// i.e. tour-level singles main draws of the Open era. Scope 'all' adds
// qualifying, Challenger, ITF and the amateur era, for later versions.
//
// ⚠️ ATP and WTA player ids OVERLAP (14,627 ids are used by both tours), so
// every id in the database carries its tour: 'atp:104925', 'wta:214544'.

export const SCHEMA_VERSION = 1;
export type Scope = 'tour' | 'all';
export const RELEASE_TABLES = ['players', 'tournaments', 'matches', 'rankings', 'elo_ratings', 'elo_calibration', 'coverage'] as const;

const TOURS = ['atp', 'wta'] as const;
type Tour = typeof TOURS[number];

const MATCH_FILE = /^(atp|wta)_matches_(\d{4}|qual_chall_\d{4}|futures_\d{4}|qual_itf_\d{4}|amateur)\.csv$/;
const TOUR_LEVEL_FILE = /^(atp|wta)_matches_(\d{4})\.csv$/;
const RANKING_FILE = /^(atp|wta)_rankings_[a-z0-9]+\.csv$/;
const PLAYER_FILE = /^(atp|wta)_players\.csv$/;
const FIRST_YEAR = 1968;

export const isDataFile = (name: string) => MATCH_FILE.test(name) || RANKING_FILE.test(name) || PLAYER_FILE.test(name);

function inScope(name: string, scope: Scope): boolean {
  if (scope === 'all') return MATCH_FILE.test(name);
  const m = name.match(TOUR_LEVEL_FILE);
  return !!m && Number(m[2]) >= FIRST_YEAR;
}

// Every CSV is read the same way: as text (the build casts each column
// itself, since old files leave whole columns empty and DuckDB would guess
// different types per file), with ragged rows padded (the amateur file's rows
// stop after the last non-empty column) and the dialect fixed (DuckDB's
// sniffer misreads the amateur file).
const CSV_OPTS = `delim=',', header=true, quote='"', escape='"', all_varchar=true,
  union_by_name=true, filename=true, null_padding=true, strict_mode=false`;

const sqlStr = (s: string) => `'${s.replaceAll("'", "''")}'`;
const sqlList = (files: string[]) => `[${files.map(sqlStr).join(', ')}]`;

const filesOf = (dir: string, test: (name: string) => boolean) =>
  existsSync(dir) ? readdirSync(dir).filter(test).sort().map(f => join(dir, f)) : [];

// The id within its tour: the source's number, or 'tml-…' for a player only
// TennisMyLife has.
const ID = (x: string) => `coalesce(TRY_CAST(${x} AS INT)::VARCHAR, nullif(regexp_extract(${x}, '^tml-[a-z0-9]+$'), ''))`;

// ── Codes ───────────────────────────────────────────────────────────────────

// Team competitions the source codes as ordinary tour events (ATP Cup and
// United Cup are level 'A' / 'I', with an 'F' round): without this, a United
// Cup rubber won in the final tie counts as an ATP title.
const TEAM_EVENT = `regexp_matches(lower(tourney_name),
  '(atp cup|united cup|laver cup|nations cup|world team cup|king''?s cup|osorio cup|hopman cup)')`;
// Next Gen Finals: coded 'F' like the Tour Finals, but the ATP counts neither
// its matches nor its title (different scoring, under-21 invitational).
const NEXT_GEN = `regexp_matches(lower(tourney_name), 'next ?gen')`;

// tourney_level -> category. One vocabulary for both tours, so a question
// like "Masters-level titles" is one filter. The raw code stays in `level`.
// The year-end finals under the names the source files them under with an
// ordinary level code (ATP 'Masters' 1970-89 as M and 2023 as A, WTA championships
// to 1999 as W).
const FINALS_EVENT = `((tour = 'atp' AND regexp_matches(lower(tourney_name), '^(masters( dec| cup)?|tour finals|atp finals)$'))
  OR (tour = 'wta' AND regexp_matches(lower(tourney_name), '^(virginia slims championships( [12])?|wta tour championships)$')))`;

// Olympic singles: the ATP files them as ordinary tour events (level A) until 2021.
const OLYMPICS = `regexp_matches(lower(tourney_name), 'olympics')`;

const CATEGORY = `CASE
  WHEN ${TEAM_EVENT} THEN 'team'
  WHEN ${NEXT_GEN} THEN 'other'
  WHEN ${FINALS_EVENT} THEN 'tour_finals'
  WHEN ${OLYMPICS} THEN 'olympics'
  WHEN level = 'G' THEN 'grand_slam'
  WHEN tour = 'atp' AND level = 'M' THEN 'masters'
  WHEN tour = 'wta' AND level IN ('PM', 'T1') THEN 'masters'
  WHEN level = 'F' THEN 'tour_finals'
  WHEN level = 'O' THEN 'olympics'
  WHEN level = 'D' THEN 'team'
  WHEN tour = 'atp' AND level = 'A' THEN 'tour'
  WHEN tour = 'wta' AND level IN ('P', 'I', 'T2', 'T3', 'T4', 'T5', 'W') THEN 'tour'
  WHEN level = 'C' THEN 'challenger'
  WHEN level = 'S' OR regexp_matches(level, '^[0-9]+(\\+H)?$') THEN 'itf'
  ELSE 'other' END`;

const LEVEL_NAME = `CASE
  WHEN ${TEAM_EVENT} THEN 'Team event'
  WHEN ${NEXT_GEN} THEN 'Next Gen Finals'
  WHEN ${FINALS_EVENT} THEN 'Tour Finals'
  WHEN ${OLYMPICS} THEN 'Olympics'
  WHEN level = 'G' THEN 'Grand Slam'
  WHEN tour = 'atp' AND level = 'M' THEN 'Masters 1000'
  WHEN tour = 'atp' AND level = 'A' THEN 'ATP Tour (250/500 and other tour-level)'
  WHEN tour = 'atp' AND level = 'C' THEN 'ATP Challenger'
  WHEN tour = 'atp' AND level = 'S' THEN 'Satellite / Futures'
  WHEN tour = 'atp' AND level = 'D' THEN 'Davis Cup'
  WHEN tour = 'wta' AND level = 'D' THEN 'Fed Cup / Billie Jean King Cup'
  WHEN level = 'F' THEN 'Tour Finals'
  WHEN level = 'O' THEN 'Olympics'
  WHEN level = 'PM' THEN 'WTA 1000 (Premier Mandatory)'
  WHEN level = 'P' THEN 'WTA 500 (Premier)'
  WHEN level = 'I' THEN 'WTA 250 (International)'
  WHEN level = 'T1' THEN 'Tier I'
  WHEN level IN ('T2', 'T3', 'T4', 'T5') THEN 'Tier ' || ['II', 'III', 'IV', 'V'][level[2]::INT - 1]
  WHEN level = 'W' THEN 'WTA Tour'
  WHEN tour = 'wta' AND level = 'C' THEN 'WTA 125'
  WHEN regexp_matches(level, '^[0-9]+(\\+H)?$') THEN 'ITF ' || upper(tour[1]) || level
  ELSE 'Other (' || coalesce(level, '?') || ')' END`;

const ROUND_ORDER = `CASE round
  WHEN 'Q1' THEN 1 WHEN 'Q2' THEN 2 WHEN 'Q3' THEN 3 WHEN 'Q4' THEN 4 WHEN 'Q5' THEN 5
  WHEN 'ER' THEN 9 WHEN 'R128' THEN 10 WHEN 'R64' THEN 11 WHEN 'R32' THEN 12 WHEN 'R16' THEN 13
  WHEN 'RR' THEN 14 WHEN 'QF' THEN 15 WHEN 'SF' THEN 16 WHEN 'BR' THEN 17 WHEN 'F' THEN 18
  ELSE 0 END`;

// Score -> sets. '6-4 3-6 7-6(5)' -> three sets; '[10-8]' is a match
// tiebreak; 'RET', 'W/O' and the like are not sets. Each set is from the
// winner's side: winner_games, loser_games, the tiebreak points in brackets
// (the set loser's, as written), whether it was a match tiebreak, and whether
// it went to a tiebreak.
const SET_STRUCTS = `[
  {
    'winner_games': TRY_CAST(regexp_extract(t, '^\\[?([0-9]+)-', 1) AS INT),
    'loser_games': TRY_CAST(regexp_extract(t, '^\\[?[0-9]+-([0-9]+)', 1) AS INT),
    'tiebreak_points': TRY_CAST(nullif(regexp_extract(t, '\\(([0-9]+)', 1), '') AS INT),
    'match_tiebreak': t LIKE '[%',
    'tiebreak': t LIKE '%(%' OR t LIKE '[%' OR t IN ('7-6', '6-7')
  }
  FOR t IN string_split(trim(score), ' ') IF regexp_matches(t, '^\\[?[0-9]+-[0-9]+')
]`;

// ── Build ───────────────────────────────────────────────────────────────────

export interface BuildInfo {
  source: string;
  source_kind: 'archive' | 'directory';
  synced_at: string;
  scope?: Scope;
  /** When the user added TennisMyLife's files, if they did. */
  tennismylife_added_at?: string;
}

export async function build(csvRoot: string, outPath: string, info: BuildInfo, log = (_: string) => {}) {
  const scope: Scope = info.scope ?? 'tour';
  const files: Record<Tour, { matches: string[]; rankings: string[]; players: string[] }> = {
    atp: { matches: [], rankings: [], players: [] },
    wta: { matches: [], rankings: [], players: [] },
  };
  for (const tour of TOURS) {
    const dir = join(csvRoot, tour);
    files[tour].matches = filesOf(dir, f => inScope(f, scope));
    files[tour].rankings = filesOf(dir, f => RANKING_FILE.test(f));
    files[tour].players = filesOf(dir, f => PLAYER_FILE.test(f));
  }
  const have = TOURS.filter(t => files[t].matches.length && files[t].players.length);
  if (!have.length) throw new Error(`No ATP or WTA match and player CSVs under ${csvRoot}.`);
  // Fingerprint of every input file (name and bytes): the weekly refresh
  // publishes a release only when this changes.
  const hash = createHash('sha256');
  const tml = tennisMyLifeFiles(join(csvRoot, 'tml')).filter(f => have.includes(f.tour as Tour));
  for (const f of [...TOURS.flatMap(t => [...files[t].matches, ...files[t].rankings, ...files[t].players]), ...tml.map(f => f.path)].sort()) {
    hash.update(relative(csvRoot, f)).update('\0').update(readFileSync(f)).update('\0');
  }
  const inputsSha256 = hash.digest('hex');

  const tmp = `${outPath}.building`;
  rmSync(tmp, { force: true });
  rmSync(`${tmp}.wal`, { force: true });
  const db = await DuckDBInstance.create(tmp);
  const c = await db.connect();
  const run = async (label: string, sql: string) => {
    const t0 = Date.now();
    await c.run(sql);
    log(`  ${label} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  };

  try {
    // Raw matches, one row per CSV row. The kind of file a row came from is
    // kept: it is the only way to tell an amateur-era Slam or a Challenger
    // qualifying match from its tourney_level alone.
    const rawSelects = have.map(tour => `
      SELECT '${tour}' AS tour, regexp_extract(filename, '${tour}_matches_([a-z_]*?)_?[0-9]*\\.csv$', 1) AS file_kind,
             TRY_CAST(nullif(regexp_extract(filename, '_([0-9]{4})\\.csv$', 1), '') AS INT) AS file_year, *
      FROM read_csv(${sqlList(files[tour].matches)}, ${CSV_OPTS})`);
    await run('read match files', `CREATE TEMP TABLE raw_matches AS
      SELECT *, 'tennis_abstract' AS source, CASE WHEN TRY_CAST(w_svpt AS INT) > 0 THEN 'tennis_abstract' END AS stats_source
      FROM (${rawSelects.join(' UNION ALL BY NAME ')})`);
    const playerSelects = have.map(tour => `
      SELECT '${tour}' AS tour, * FROM read_csv(${sqlList(files[tour].players)}, ${CSV_OPTS})`);
    await run('read player files', `CREATE TEMP TABLE raw_players AS ${playerSelects.join(' UNION ALL BY NAME ')}`);
    const imported = tml.length ? await importTennisMyLife(c, tml, log) : null;

    await run('matches', `
      CREATE TABLE matches AS
      WITH typed AS (
        SELECT
          tour,
          CASE file_kind WHEN '' THEN 'tour_level' ELSE file_kind END AS source_file,
          source, stats_source,
          -- The season: the year of the source file, so an event starting in
          -- late December counts in the season it opens (United Cup 2025
          -- starts 2024-12-27). The amateur file has no year: the date's.
          coalesce(file_year, year(TRY_STRPTIME(tourney_date, '%Y%m%d'))) AS year,
          trim(tourney_id) AS tourney_id,
          trim(tourney_name) AS tourney_name,
          CASE WHEN surface IS NULL OR trim(surface) = '' THEN NULL ELSE upper(trim(surface)[1]) || lower(trim(surface)[2:]) END AS surface,
          TRY_CAST(draw_size AS INT) AS draw_size,
          trim(tourney_level) AS level,
          TRY_STRPTIME(tourney_date, '%Y%m%d')::DATE AS tourney_date,
          TRY_CAST(match_num AS INT) AS match_num,
          upper(trim(round)) AS round,
          TRY_CAST(best_of AS INT) AS best_of,
          nullif(trim(score), '') AS score,
          TRY_CAST(minutes AS INT) AS minutes,
          tour || ':' || ${ID('winner_id')} AS winner_id,
          trim(winner_name) AS winner_name,
          nullif(trim(winner_seed), '') AS winner_seed,
          nullif(upper(trim(winner_entry)), '') AS winner_entry,
          nullif(trim(winner_hand), 'U') AS winner_hand,
          TRY_CAST(winner_ht AS INT) AS winner_ht,
          nullif(trim(winner_ioc), '') AS winner_ioc,
          round(TRY_CAST(winner_age AS DOUBLE), 1) AS winner_age,
          TRY_CAST(winner_rank AS INT) AS winner_rank,
          TRY_CAST(winner_rank_points AS INT) AS winner_rank_points,
          tour || ':' || ${ID('loser_id')} AS loser_id,
          trim(loser_name) AS loser_name,
          nullif(trim(loser_seed), '') AS loser_seed,
          nullif(upper(trim(loser_entry)), '') AS loser_entry,
          nullif(trim(loser_hand), 'U') AS loser_hand,
          TRY_CAST(loser_ht AS INT) AS loser_ht,
          nullif(trim(loser_ioc), '') AS loser_ioc,
          round(TRY_CAST(loser_age AS DOUBLE), 1) AS loser_age,
          TRY_CAST(loser_rank AS INT) AS loser_rank,
          TRY_CAST(loser_rank_points AS INT) AS loser_rank_points,
          TRY_CAST(w_ace AS INT) AS w_ace, TRY_CAST(w_df AS INT) AS w_df, TRY_CAST(w_svpt AS INT) AS w_svpt,
          TRY_CAST(w_1stIn AS INT) AS w_1stIn, TRY_CAST(w_1stWon AS INT) AS w_1stWon, TRY_CAST(w_2ndWon AS INT) AS w_2ndWon,
          TRY_CAST(w_SvGms AS INT) AS w_SvGms, TRY_CAST(w_bpSaved AS INT) AS w_bpSaved, TRY_CAST(w_bpFaced AS INT) AS w_bpFaced,
          TRY_CAST(l_ace AS INT) AS l_ace, TRY_CAST(l_df AS INT) AS l_df, TRY_CAST(l_svpt AS INT) AS l_svpt,
          TRY_CAST(l_1stIn AS INT) AS l_1stIn, TRY_CAST(l_1stWon AS INT) AS l_1stWon, TRY_CAST(l_2ndWon AS INT) AS l_2ndWon,
          TRY_CAST(l_SvGms AS INT) AS l_SvGms, TRY_CAST(l_bpSaved AS INT) AS l_bpSaved, TRY_CAST(l_bpFaced AS INT) AS l_bpFaced
        FROM raw_matches
        WHERE ${ID('winner_id')} IS NOT NULL AND ${ID('loser_id')} IS NOT NULL
          -- A handful of source rows have the same player on both sides
          -- (unknown players, typos): not a match anyone can use.
          AND ${ID('winner_id')} <> ${ID('loser_id')}
      ),
      -- Some rows appear twice, byte for byte (WTA qualifying 1979, …).
      deduped AS (
        SELECT * FROM typed
        QUALIFY row_number() OVER (PARTITION BY tour, tourney_id, round, match_num, winner_id, loser_id ORDER BY source_file) = 1
      ),
      coded AS (
        SELECT *,
          ${CATEGORY} AS category,
          ${LEVEL_NAME} AS level_name,
          -- Q1…Q5 only: 'QF' is a quarterfinal, not qualifying.
          CASE WHEN regexp_matches(round, '^Q[0-9]+$') THEN 'qualifying' ELSE 'main' END AS draw,
          ${ROUND_ORDER} AS round_order,
          CASE
            WHEN score IS NULL OR upper(score) IN ('UNK', 'UNKNOWN', 'NA') THEN 'unknown'
            WHEN upper(score) LIKE '%W/O%' OR upper(score) LIKE '%WALKOVER%' THEN 'walkover'
            WHEN upper(score) LIKE '%RET%' THEN 'retirement'
            WHEN upper(score) LIKE '%DEF%' OR upper(score) LIKE '%DISQ%' THEN 'default'
            WHEN upper(score) LIKE '%ABD%' OR upper(score) LIKE '%ABN%' THEN 'abandoned'
            ELSE 'completed' END AS outcome,
          ${SET_STRUCTS} AS raw_sets
        FROM deduped
      ),
      parsed AS (
        -- A set is finished unless it is the last set of a match that did not
        -- finish and it does not look finished (a tiebreak, or 6+ games with
        -- a 2-game lead): '6-3 3-0 RET' has one finished set.
        SELECT * EXCLUDE (raw_sets),
          list_transform(raw_sets, lambda s, i: struct_insert(s, finished :=
            outcome = 'completed' OR i < len(raw_sets) OR s.tiebreak
            OR (greatest(s.winner_games, s.loser_games) >= 6 AND abs(s.winner_games - s.loser_games) >= 2))) AS sets
        FROM coded
      )
      SELECT
        tour || ':' || tourney_id || ':' || round || ':' || coalesce(match_num::VARCHAR, '?')
          || CASE WHEN n > 1 THEN '#' || n ELSE '' END AS match_id,
        tour || ':' || tourney_id AS tournament_id,
        NULL::VARCHAR AS event_id,      -- filled in below (events.ts)
        NULL::VARCHAR AS event_name,
        * EXCLUDE (n),
        category IN ('grand_slam', 'masters', 'tour_finals', 'tour', 'olympics', 'team') AND draw = 'main' AS tour_level,
        len(sets) AS sets_played,
        len([s FOR s IN sets IF s.finished AND s.winner_games > s.loser_games]) AS w_sets,
        len([s FOR s IN sets IF s.finished AND s.winner_games < s.loser_games]) AS l_sets,
        -- Games won; a match tiebreak counts as one game.
        coalesce(list_sum([CASE WHEN s.match_tiebreak THEN (s.winner_games > s.loser_games)::INT ELSE s.winner_games END FOR s IN sets]), 0) AS w_games,
        coalesce(list_sum([CASE WHEN s.match_tiebreak THEN (s.winner_games < s.loser_games)::INT ELSE s.loser_games END FOR s IN sets]), 0) AS l_games,
        len([s FOR s IN sets IF s.tiebreak AND s.winner_games > s.loser_games]) AS w_tiebreaks,
        len([s FOR s IN sets IF s.tiebreak AND s.winner_games < s.loser_games]) AS l_tiebreaks,
        outcome = 'completed' AND best_of IS NOT NULL AND len(sets) = best_of AS deciding_set,
        -- Point-level serve and return numbers on both sides (aces, 1st/2nd
        -- serve points, break points): what the percentages need.
        coalesce(w_svpt, 0) > 0 AND coalesce(l_svpt, 0) > 0 AND w_1stIn IS NOT NULL AND l_1stIn IS NOT NULL
          AND w_1stWon IS NOT NULL AND l_1stWon IS NOT NULL AND w_2ndWon IS NOT NULL AND l_2ndWon IS NOT NULL AS has_stats,
        -- Service games too, which hold and break rates need. WTA matches
        -- before 2015 often have the point numbers but not these.
        coalesce(w_svpt, 0) > 0 AND coalesce(l_svpt, 0) > 0 AND w_1stIn IS NOT NULL AND l_1stIn IS NOT NULL
          AND w_1stWon IS NOT NULL AND l_1stWon IS NOT NULL AND w_2ndWon IS NOT NULL AND l_2ndWon IS NOT NULL
          AND coalesce(w_SvGms, 0) > 0 AND coalesce(l_SvGms, 0) > 0 AND w_bpFaced IS NOT NULL AND l_bpFaced IS NOT NULL AS has_game_stats
      FROM (
        SELECT *, row_number() OVER (PARTITION BY tour, tourney_id, round, match_num ORDER BY winner_id, loser_id) AS n
        FROM parsed
      )
      ORDER BY tour, tourney_date, tourney_id, round_order, match_num
    `);

    const rankSelects = have.filter(t => files[t].rankings.length).map(tour => `
      SELECT '${tour}' AS tour, ranking_date, "rank", player, points
      FROM read_csv(${sqlList(files[tour].rankings)}, ${CSV_OPTS})`);
    if (rankSelects.length) {
      // Weekly lists as published; gaps (1982, most of 1973–1984) stay gaps.
      await run('rankings', `
        CREATE TABLE rankings AS
        SELECT tour,
               TRY_STRPTIME(ranking_date, '%Y%m%d')::DATE AS ranking_date,
               TRY_CAST("rank" AS INT) AS "rank",
               tour || ':' || TRY_CAST(player AS INT) AS player_id,
               TRY_CAST(points AS INT) AS points
        FROM (${rankSelects.join(' UNION ALL BY NAME ')})
        WHERE TRY_CAST(player AS INT) IS NOT NULL AND TRY_STRPTIME(ranking_date, '%Y%m%d') IS NOT NULL
        QUALIFY row_number() OVER (PARTITION BY tour, ranking_date, player ORDER BY TRY_CAST("rank" AS INT)) = 1
        ORDER BY tour, ranking_date, "rank"`);
    } else {
      await run('rankings (none found)', `CREATE TABLE rankings (tour VARCHAR, ranking_date DATE, "rank" INT, player_id VARCHAR, points INT)`);
    }

    if (imported) await ranksFromLists(c);

    // One row per tournament edition; event_id / event_name tie the editions
    // of one event together across years (see events.ts).
    await run('tournaments', `
      CREATE TABLE tournaments AS
      WITH e AS (
        SELECT tournament_id, any_value(tour) AS tour, any_value(tourney_id) AS tourney_id,
          any_value(tourney_name ORDER BY round_order DESC) AS tourney_name,
          min(tourney_date) AS tourney_date, min(year) AS year,
          mode(surface) AS surface, max(draw_size) AS draw_size,
          any_value(level ORDER BY draw = 'main' DESC) AS level,
          any_value(level_name ORDER BY draw = 'main' DESC) AS level_name,
          any_value(category ORDER BY draw = 'main' DESC) AS category,
          bool_or(tour_level) AS tour_level,
          max(best_of) FILTER (WHERE draw = 'main') AS best_of,
          count(*) FILTER (WHERE draw = 'main') AS main_draw_matches,
          count(*) FILTER (WHERE draw = 'qualifying') AS qualifying_matches,
          any_value(winner_id) FILTER (WHERE round = 'F' AND draw = 'main') AS champion_id,
          any_value(winner_name) FILTER (WHERE round = 'F' AND draw = 'main') AS champion_name,
          any_value(loser_id) FILTER (WHERE round = 'F' AND draw = 'main') AS runner_up_id,
          any_value(loser_name) FILTER (WHERE round = 'F' AND draw = 'main') AS runner_up_name,
          any_value(score) FILTER (WHERE round = 'F' AND draw = 'main') AS final_score
        FROM matches GROUP BY tournament_id
      )
      SELECT tournament_id, tour, tourney_id, NULL::VARCHAR AS event_id, NULL::VARCHAR AS event_name,
             * EXCLUDE (tournament_id, tour, tourney_id)
      FROM e ORDER BY tour, tourney_date, tournament_id`);
    await linkEditions(c);
    log('  events linked across years');

    // Players, with what search needs to put the right "Nadal" first.
    await run('players', `
      CREATE TABLE players AS
      WITH p AS (
        SELECT
          tour || ':' || ${ID('player_id')} AS player_id, tour,
          TRY_CAST(player_id AS INT) AS source_id,
          nullif(trim(name_first), '') AS first_name, nullif(trim(name_last), '') AS last_name,
          nullif(trim(hand), 'U') AS hand,
          TRY_STRPTIME(dob, '%Y%m%d')::DATE AS dob,
          nullif(trim(ioc), '') AS country,
          TRY_CAST(height AS INT) AS height_cm,
          nullif(trim(wikidata_id), '') AS wikidata_id
        FROM raw_players
        WHERE ${ID('player_id')} IS NOT NULL
        QUALIFY row_number() OVER (PARTITION BY tour, ${ID('player_id')}) = 1
      ),
      -- Walkovers are not matches played, but a final won by walkover is
      -- still a title.
      appearances AS (
        SELECT winner_id AS player_id, tourney_date, tour_level, outcome <> 'walkover' AS played,
               round = 'F' AND draw = 'main' AND category <> 'team' AS title
        FROM matches
        UNION ALL
        SELECT loser_id, tourney_date, tour_level, outcome <> 'walkover', false FROM matches
      ),
      m AS (
        SELECT player_id,
               count(*) FILTER (WHERE played) AS matches,
               count(*) FILTER (WHERE played AND tour_level) AS tour_level_matches,
               count(*) FILTER (WHERE title AND tour_level) AS tour_level_titles,
               min(tourney_date) FILTER (WHERE played) AS first_match, max(tourney_date) FILTER (WHERE played) AS last_match
        FROM appearances GROUP BY player_id
      ),
      r AS (
        SELECT player_id, min("rank") AS best_rank,
               min(ranking_date) FILTER (WHERE "rank" = best) AS best_rank_date
        FROM (SELECT *, min("rank") OVER (PARTITION BY player_id) AS best FROM rankings)
        GROUP BY player_id
      )
      SELECT p.player_id, p.tour, p.source_id,
             trim(concat_ws(' ', p.first_name, p.last_name)) AS name,
             p.first_name, p.last_name, p.hand, p.dob, p.country, p.height_cm, p.wikidata_id,
             coalesce(m.matches, 0) AS matches,
             coalesce(m.tour_level_matches, 0) AS tour_level_matches,
             coalesce(m.tour_level_titles, 0) AS tour_level_titles,
             m.first_match, m.last_match, r.best_rank, r.best_rank_date,
             lower(strip_accents(trim(concat_ws(' ', p.first_name, p.last_name)))) AS search_name
      FROM p LEFT JOIN m USING (player_id) LEFT JOIN r USING (player_id)
      ORDER BY p.tour, p.source_id, p.player_id`);

    const t0 = Date.now();
    const eloRows = await buildElo(c, `${tmp}.elo.csv`);
    await calibrateElo(c);
    log(`  elo_ratings: ${eloRows} rows, forecasts calibrated (${((Date.now() - t0) / 1000).toFixed(1)}s)`);

    await createPlayerMatchesView(c);
    await run('coverage', COVERAGE_SQL);

    const { failures, warnings } = await checkIntegrity(c);
    for (const w of warnings) log(`  warning: ${w}`);
    if (failures.length) throw new Error(`Integrity checks failed:\n  ${failures.join('\n  ')}`);
    log('  integrity checks passed');

    const meta = await manifestOf(c, info, scope, imported);
    meta['inputs_sha256'] = inputsSha256;
    if (warnings.length) meta['warnings'] = JSON.stringify(warnings);
    await c.run(`CREATE TABLE dataset_info (key VARCHAR PRIMARY KEY, value VARCHAR)`);
    for (const [k, v] of Object.entries(meta)) {
      await c.run(`INSERT INTO dataset_info VALUES ($k, $v)`, { k, v });
    }
    await c.run('CHECKPOINT');
    log(`  done: ${TOURS.map(t => meta[`${t}_matches`] ? `${t} ${meta[`${t}_matches`]} matches` : '').filter(Boolean).join(', ')}`);
    c.closeSync();
    db.closeSync();
    renameSync(tmp, outPath);
    rmSync(`${tmp}.wal`, { force: true });
    return meta;
  } catch (e) {
    c.closeSync();
    db.closeSync();
    rmSync(tmp, { force: true });
    rmSync(`${tmp}.wal`, { force: true });
    throw e;
  } finally {
    rmSync(`${tmp}.elo.csv`, { force: true });
  }
}

// The player's-eye view: every match twice, once from each side. The score
// is turned around for the loser ('6-4 3-6' -> '4-6 6-3'). A view, not a
// table, so the release stays one row per match.
async function createPlayerMatchesView(c: DuckDBConnection) {
  const common = `match_id, tournament_id, event_id, event_name, tour, tourney_id, tourney_name, tourney_date, year,
    surface, level, level_name, category, tour_level, draw, round, round_order, best_of, outcome, minutes,
    has_stats, has_game_stats`;
  const side = (me: 'winner' | 'loser', op: 'winner' | 'loser', m: 'w' | 'l', o: 'w' | 'l') => `
    ${me}_id AS player_id, ${me}_name AS player_name, ${me}_rank AS player_rank,
    ${me}_rank_points AS player_rank_points, ${me}_seed AS player_seed, ${me}_entry AS player_entry,
    ${me}_age AS player_age, ${me}_ioc AS player_ioc, ${me}_hand AS player_hand, ${me}_ht AS player_ht,
    ${op}_id AS opponent_id, ${op}_name AS opponent_name, ${op}_rank AS opponent_rank,
    ${op}_rank_points AS opponent_rank_points, ${op}_seed AS opponent_seed, ${op}_entry AS opponent_entry,
    ${op}_ioc AS opponent_ioc, ${op}_hand AS opponent_hand, ${op}_age AS opponent_age, ${op}_ht AS opponent_ht,
    ${me === 'winner'} AS won, score,
    sets_played, deciding_set, ${m}_sets AS sets_won, ${o}_sets AS sets_lost,
    ${m}_games AS games_won, ${o}_games AS games_lost,
    ${m}_tiebreaks AS tiebreaks_won, ${o}_tiebreaks AS tiebreaks_lost,
    ${m}_ace AS ace, ${m}_df AS df, ${m}_svpt AS svpt, ${m}_1stIn AS first_in, ${m}_1stWon AS first_won,
    ${m}_2ndWon AS second_won, ${m}_SvGms AS sv_gms, ${m}_bpSaved AS bp_saved, ${m}_bpFaced AS bp_faced,
    ${o}_ace AS opp_ace, ${o}_df AS opp_df, ${o}_svpt AS opp_svpt, ${o}_1stIn AS opp_first_in,
    ${o}_1stWon AS opp_first_won, ${o}_2ndWon AS opp_second_won, ${o}_SvGms AS opp_sv_gms,
    ${o}_bpSaved AS opp_bp_saved, ${o}_bpFaced AS opp_bp_faced`;
  const flipped = `array_to_string(list_transform(string_split(trim(score), ' '), lambda t:
      CASE WHEN regexp_matches(t, '^\\[[0-9]+-[0-9]+\\]$') THEN regexp_replace(t, '^\\[([0-9]+)-([0-9]+)\\]$', '[\\2-\\1]')
           WHEN regexp_matches(t, '^[0-9]+-[0-9]+') THEN regexp_replace(t, '^([0-9]+)-([0-9]+)', '\\2-\\1')
           ELSE t END), ' ')`;
  await c.run(`
    CREATE VIEW player_matches AS
    SELECT ${common}, ${side('winner', 'loser', 'w', 'l')}, score AS player_score FROM matches
    UNION ALL
    SELECT ${common}, ${side('loser', 'winner', 'l', 'w')}, ${flipped} AS player_score FROM matches`);
}

// ── Integrity checks ────────────────────────────────────────────────────────
// Run on every build: keys unique, every match points to known players and a
// known tournament, every Elo row to a match. A failure stops the build and
// the old database stays in place.

const UNIQUE_KEYS: [string, string][] = [
  ['players', 'player_id'],
  ['tournaments', 'tournament_id'],
  ['matches', 'match_id'],
  ['rankings', 'tour, ranking_date, player_id'],
  ['elo_ratings', 'player_id, match_id'],
  ['elo_calibration', 'tour, best_of, basis'],
  ['coverage', 'table_name, tour, year, category, level, column_name'],
];

async function checkIntegrity(c: DuckDBConnection): Promise<{ failures: string[]; warnings: string[] }> {
  const count = async (sql: string) => Number((await c.runAndReadAll(sql)).getRows()[0]?.[0] ?? 0);
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const [table, key] of UNIQUE_KEYS) {
    const dupes = await count(`SELECT count(*) FROM (SELECT ${key} FROM ${table} GROUP BY ALL HAVING count(*) > 1)`);
    if (dupes) failures.push(`${table}: ${dupes} duplicate keys (${key})`);
  }
  const orphans: [string, string, boolean][] = [
    ['matches with an unknown winner', `SELECT count(*) FROM matches WHERE winner_id NOT IN (SELECT player_id FROM players)`, true],
    ['matches with an unknown loser', `SELECT count(*) FROM matches WHERE loser_id NOT IN (SELECT player_id FROM players)`, true],
    ['matches with an unknown tournament', `SELECT count(*) FROM matches WHERE tournament_id NOT IN (SELECT tournament_id FROM tournaments)`, true],
    ['matches without an event', `SELECT count(*) FROM matches WHERE event_id IS NULL`, true],
    ['Elo rows with an unknown match', `SELECT count(*) FROM elo_ratings WHERE match_id NOT IN (SELECT match_id FROM matches)`, true],
    // The source ranking files list some players its player file lacks.
    ['ranking rows with an unknown player', `SELECT count(*) FROM rankings WHERE player_id NOT IN (SELECT player_id FROM players)`, false],
  ];
  for (const [label, sql, hard] of orphans) {
    const n = await count(sql);
    if (n) (hard ? failures : warnings).push(`${n} ${label}`);
  }
  return { failures, warnings };
}

// Writes event_id / event_name into tournaments and matches (see events.ts).
async function linkEditions(c: DuckDBConnection) {
  const editions = (await c.runAndReadAll(`
    SELECT tournament_id, tour, tourney_id, tourney_name, year, tourney_date::VARCHAR AS tourney_date, category FROM tournaments`))
    .getRowObjectsJS() as unknown as Edition[];
  const links = linkEvents(editions.map(e => ({ ...e, year: Number(e.year) })));
  await c.run('CREATE TEMP TABLE event_map (tournament_id VARCHAR, event_id VARCHAR, event_name VARCHAR)');
  for (let i = 0; i < links.length; i += 1000) {
    const values = links.slice(i, i + 1000).map(l => `(${sqlStr(l.tournament_id)}, ${sqlStr(l.event_id)}, ${sqlStr(l.event_name)})`);
    await c.run(`INSERT INTO event_map VALUES ${values.join(', ')}`);
  }
  await c.run(`UPDATE tournaments SET event_id = m.event_id, event_name = m.event_name FROM event_map m WHERE tournaments.tournament_id = m.tournament_id`);
  await c.run(`UPDATE matches SET event_id = m.event_id, event_name = m.event_name FROM event_map m WHERE matches.tournament_id = m.tournament_id`);
}

// ── Coverage ────────────────────────────────────────────────────────────────

// Share of filled values per column, by tour, year and level, measured on the
// data itself. It feeds the data_coverage tool and the guardrails skill: "is
// there serve data for WTA 2003?" is answered from here, not from memory.
const COVERAGE_MATCH_COLS = [
  'surface', 'draw_size', 'score', 'best_of', 'minutes',
  'winner_seed', 'winner_entry', 'winner_hand', 'winner_ht', 'winner_ioc', 'winner_age', 'winner_rank', 'winner_rank_points',
  'loser_seed', 'loser_entry', 'loser_hand', 'loser_ht', 'loser_ioc', 'loser_age', 'loser_rank', 'loser_rank_points',
  'w_ace', 'w_df', 'w_svpt', 'w_1stIn', 'w_1stWon', 'w_2ndWon', 'w_SvGms', 'w_bpSaved', 'w_bpFaced',
  'l_ace', 'l_df', 'l_svpt', 'l_1stIn', 'l_1stWon', 'l_2ndWon', 'l_SvGms', 'l_bpSaved', 'l_bpFaced',
];
const COVERAGE_PLAYER_COLS = ['hand', 'dob', 'country', 'height_cm', 'wikidata_id'];

const COVERAGE_SQL = `
  CREATE TABLE coverage AS
  WITH m AS (
    SELECT tour, year, category, level, count(*) AS "rows",
           count(*) FILTER (WHERE has_stats) AS has_stats,
           count(*) FILTER (WHERE has_game_stats) AS has_game_stats,
           ${COVERAGE_MATCH_COLS.map(c => `count(${c}) AS ${c}`).join(', ')}
    FROM matches GROUP BY ALL
  ),
  matches_long AS (
    SELECT 'matches' AS table_name, tour, year, category, level, column_name, "rows", filled
    FROM m UNPIVOT (filled FOR column_name IN (has_stats, has_game_stats, ${COVERAGE_MATCH_COLS.join(', ')}))
  ),
  p AS (
    SELECT tour, count(*) AS "rows", ${COVERAGE_PLAYER_COLS.map(c => `count(${c}) AS ${c}`).join(', ')}
    FROM players WHERE matches > 0 GROUP BY tour
  ),
  players_long AS (
    SELECT 'players' AS table_name, tour, NULL::INT AS year, NULL::VARCHAR AS category, NULL::VARCHAR AS level,
           column_name, "rows", filled
    FROM p UNPIVOT (filled FOR column_name IN (${COVERAGE_PLAYER_COLS.join(', ')}))
  ),
  -- Rankings: how many weekly lists each year has (52 or 53 when complete).
  rankings_long AS (
    SELECT 'rankings' AS table_name, tour, year(ranking_date) AS year, NULL::VARCHAR AS category, NULL::VARCHAR AS level,
           'weekly_lists' AS column_name, 52 AS "rows", count(DISTINCT ranking_date) AS filled
    FROM rankings GROUP BY ALL
  )
  SELECT table_name, tour, year, category, level, column_name, "rows", filled,
         round(least(filled::DOUBLE / nullif("rows", 0), 1), 4) AS filled_share
  FROM (SELECT * FROM matches_long UNION ALL BY NAME SELECT * FROM players_long UNION ALL BY NAME SELECT * FROM rankings_long)
  ORDER BY table_name, tour, year, category, level, column_name`;

// ── Manifest and release ────────────────────────────────────────────────────

async function manifestOf(c: DuckDBConnection, info: BuildInfo, scope: Scope, tml: Imported | null): Promise<Record<string, string>> {
  const q = async (sql: string) => (await c.runAndReadAll(sql)).getRowObjectsJson();
  const span = await q(`
    SELECT tour, count(*) AS matches, min(tourney_date)::VARCHAR AS first, max(tourney_date)::VARCHAR AS last
    FROM matches GROUP BY tour ORDER BY tour`);
  const lastRanking = await q(`SELECT tour, max(ranking_date)::VARCHAR AS d FROM rankings GROUP BY tour`);
  const counts = await q(RELEASE_TABLES.map(t => `SELECT '${t}' AS t, count(*) AS n FROM ${t}`).join(' UNION ALL '));
  const now = new Date();
  const meta: Record<string, string> = {
    version: `${now.getUTCFullYear()}.${String(now.getUTCMonth() + 1).padStart(2, '0')}.${String(now.getUTCDate()).padStart(2, '0')}`,
    schema_version: String(SCHEMA_VERSION),
    scope: scope === 'tour' ? 'tour-level singles main draws, 1968 on' : 'every level in the source',
    source: info.source,
    source_kind: info.source_kind,
    synced_at: info.synced_at,
    built_at: now.toISOString(),
    license: 'CC BY-NC-SA 4.0 (https://creativecommons.org/licenses/by-nc-sa/4.0/)',
    attribution: 'Data by Jeff Sackmann / Tennis Abstract (tennis_atp, tennis_wta), CC BY-NC-SA 4.0. The derived tables (elo_ratings, elo_calibration, coverage) carry the same license.',
    elo: JSON.stringify(ELO_PARAMS),
    row_counts: JSON.stringify(Object.fromEntries(counts.map(r => [r['t'], Number(r['n'])]))),
  };
  for (const r of span) {
    const t = String(r['tour']);
    meta[`${t}_matches`] = String(r['matches']);
    meta[`${t}_first_match`] = String(r['first']);
    meta[`${t}_last_match`] = String(r['last']);
  }
  for (const r of lastRanking) meta[`${r['tour']}_last_ranking`] = String(r['d']);
  if (tml) {
    // Whoever reads this database must learn from the database itself which
    // rows are TennisMyLife's and that they may not be passed on.
    meta['tennismylife'] = JSON.stringify({ url: TENNISMYLIFE, added_at: info.tennismylife_added_at ?? null, ...tml });
    meta['license'] = `Rows from Tennis Abstract: ${meta['license']}. Rows from TennisMyLife (source or stats_source = 'tennismylife'): personal, educational and non-commercial research use only, not to be passed on (terms: ${TENNISMYLIFE_PAGE}).`;
    meta['attribution'] = `${meta['attribution']!.replace(/ The derived tables.*$/, '')} Later matches, and serve statistics it lacks, by TennisMyLife (${TENNISMYLIFE}).`;
  }
  return meta;
}

/**
 * A release: one Parquet file per table, the DuckDB file, and manifest.json
 * (version, row counts, build date, source, scope). Written to `outDir`.
 */
// Writes a release: one Parquet file per table, the DuckDB file and
// manifest.json. With the previous release's manifest, refuses to write one
// in which a table lost rows, unless allowShrink says the drop is known.
export async function exportRelease(dbFile: string, outDir: string,
  opts: { previousManifest?: string; allowShrink?: boolean } = {}, log = (_: string) => {}) {
  const db = await DuckDBInstance.create(dbFile, { access_mode: 'READ_ONLY' });
  const c = await db.connect();
  try {
    // A release is made to be shared, and TennisMyLife's terms do not allow
    // passing its data on. There is no flag to get round this.
    const theirs = await c.runAndReadAll(`SELECT 1 FROM dataset_info WHERE key = 'tennismylife'`);
    if (theirs.currentRowCount) {
      throw new Error('This database holds TennisMyLife data, which may not be redistributed. '
        + 'Build one without it first: opentennisdata sync --no-tennismylife');
    }
    if (opts.previousManifest) {
      const before = JSON.parse(readFileSync(opts.previousManifest, 'utf8')) as { row_counts?: Record<string, number>; version?: string };
      const now = JSON.parse(String((await c.runAndReadAll(`SELECT value FROM dataset_info WHERE key = 'row_counts'`)).getRows()[0]?.[0] ?? '{}')) as Record<string, number>;
      const drops = Object.entries(before.row_counts ?? {})
        .filter(([t, n]) => (now[t] ?? 0) < n)
        .map(([t, n]) => `${t}: ${n} -> ${now[t] ?? 0}`);
      if (drops.length && !opts.allowShrink) {
        throw new Error(`Row counts dropped since ${before.version ?? 'the previous release'}:\n  ${drops.join('\n  ')}\n`
          + 'Find out why; pass --allow-shrink once the drop is explained.');
      }
      for (const d of drops) log(`  allowed drop: ${d}`);
    }
    mkdirSync(outDir, { recursive: true });
    for (const t of RELEASE_TABLES) {
      const file = join(outDir, `${t}.parquet`);
      const exclude = t === 'players' ? ' EXCLUDE (search_name)' : '';
      await c.run(`COPY (SELECT *${exclude} FROM ${t}) TO ${sqlStr(file)} (FORMAT parquet, COMPRESSION zstd)`);
      log(`  ${t}.parquet`);
    }
    const meta = Object.fromEntries((await c.runAndReadAll('SELECT key, value FROM dataset_info ORDER BY key'))
      .getRowObjectsJson().map(r => [String(r['key']), String(r['value'])]));
    const manifest = {
      ...meta,
      elo: JSON.parse(meta['elo'] ?? '{}'),
      row_counts: JSON.parse(meta['row_counts'] ?? '{}'),
      files: [...RELEASE_TABLES.map(t => `${t}.parquet`), 'tennis.duckdb'],
    };
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    log('  manifest.json');
  } finally {
    c.closeSync();
    db.closeSync();
  }
  copyFileSync(dbFile, join(outDir, 'tennis.duckdb'));
  log('  tennis.duckdb');
}
