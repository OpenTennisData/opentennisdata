import type { Params, Row, TennisDb } from './db.js';
import { type MatchFilters, STATS_AGG, type Tour, UserError, filterSql, withFlags } from './tennis.js';

// Ranked lists across a tour: the queries behind the leaders tool.

export const LEADER_STATS = [
  'matches_won', 'matches_played', 'win_pct', 'titles', 'finals', 'win_streak', 'aces', 'tiebreaks_won', 'tiebreak_win_pct',
  'deciding_sets_won', 'deciding_set_win_pct', 'hold_pct', 'break_pct', 'serve_points_won_pct', 'return_points_won_pct',
  'first_serve_in_pct', 'first_serve_won_pct', 'second_serve_won_pct', 'ace_pct', 'double_fault_pct',
  'break_points_saved_pct', 'break_points_converted_pct',
] as const;
export type LeaderStat = typeof LEADER_STATS[number];

interface Stat {
  /** Heading: "ATP leaders, <label>". */
  label: string;
  /** What the number is: a count of something, or a percentage. */
  unit: string;
  /** Over the grouped rows (STATS_AGG's columns); default: the column of the stat's own name. */
  value?: string;
  /** For a percentage: what it is taken over, and the count of it. */
  sample?: { sql: string; what: string };
  /** The match flag the number needs. */
  needs?: 'has_stats' | 'has_game_stats';
}

const TIEBREAKS = { sql: 'tiebreaks_won + tiebreaks_lost', what: 'tie-breaks' };
const DECIDERS = { sql: 'deciding_sets_won + deciding_sets_lost', what: 'deciding sets' };
const WITH_STATS = { sql: 'matches_with_stats', what: 'matches with statistics' };
const WITH_GAMES = { sql: 'matches_with_game_stats', what: 'matches with service games counted' };
const serve = (label: string): Stat => ({ label, unit: '%', sample: WITH_STATS, needs: 'has_stats' });

export const STATS: Record<LeaderStat, Stat> = {
  matches_won: { label: 'matches won', unit: 'wins', value: 'wins' },
  matches_played: { label: 'matches played', unit: 'matches', value: 'matches' },
  win_pct: { label: 'share of matches won', unit: '%', sample: { sql: 'matches', what: 'matches' } },
  titles: { label: 'titles', unit: 'titles' },
  finals: { label: 'finals reached', unit: 'finals' },
  win_streak: { label: 'longest winning streaks', unit: 'wins in a row' },
  aces: { label: 'aces', unit: 'aces', needs: 'has_stats' },
  tiebreaks_won: { label: 'tie-breaks won', unit: 'tie-breaks won' },
  tiebreak_win_pct: { label: 'share of tie-breaks won', unit: '%', value: `100.0 * tiebreaks_won / nullif(${TIEBREAKS.sql}, 0)`, sample: TIEBREAKS },
  deciding_sets_won: { label: 'deciding sets won', unit: 'deciding sets won' },
  deciding_set_win_pct: { label: 'share of deciding sets won', unit: '%', value: `100.0 * deciding_sets_won / nullif(${DECIDERS.sql}, 0)`, sample: DECIDERS },
  hold_pct: { label: 'service games held', unit: '%', sample: WITH_GAMES, needs: 'has_game_stats' },
  break_pct: { label: 'return games won (breaks)', unit: '%', sample: WITH_GAMES, needs: 'has_game_stats' },
  serve_points_won_pct: serve('serve points won'),
  return_points_won_pct: serve('return points won'),
  first_serve_in_pct: serve('first serves in'),
  first_serve_won_pct: serve('points won on first serve'),
  second_serve_won_pct: serve('points won on second serve'),
  ace_pct: serve('aces per serve point'),
  double_fault_pct: serve('double faults per serve point'),
  break_points_saved_pct: { label: 'break points saved', unit: '%', sample: { sql: 'break_points_faced', what: 'break points faced' }, needs: 'has_stats' },
  break_points_converted_pct: { label: 'break points converted', unit: '%', sample: { sql: 'break_point_chances', what: 'break-point chances' }, needs: 'has_stats' },
};

export const isRate = (stat: LeaderStat) => STATS[stat].unit === '%';

/**
 * SQL for the bar a percentage has to clear, as one value: the caller's, or a
 * quarter of the largest sample in the pool `v`, rounded down to a round
 * number. That follows the question, so a career list and a one-season list
 * each get a fair one.
 */
export const bar = (min: number | undefined, sample: string) => (min !== undefined ? '$min_sample::DOUBLE'
  : `(SELECT greatest(1, CASE WHEN max(${sample}) >= 400 THEN floor(max(${sample}) / 40) * 10
       WHEN max(${sample}) >= 80 THEN floor(max(${sample}) / 20) * 5 ELSE ceil(max(${sample}) / 4) END) FROM v)`);

export interface LeaderOptions {
  stat: LeaderStat;
  filters: MatchFilters;
  /** Only players whose last match is on or after this date. */
  active_since?: string;
  country?: string;
  min_sample?: number;
  lowest_first?: boolean;
  limit: number;
}

export async function leaders(db: TennisDb, tour: Tour, o: LeaderOptions) {
  const def = STATS[o.stat];
  if (o.stat === 'titles' || o.stat === 'finals') {
    if (o.filters.opponent_rank_max) throw new UserError(`"${o.stat}" counts tournaments, so opponent_rank_max does not apply to it. Use matches_won with it.`);
    if (o.filters.category?.length === 1 && o.filters.category[0] === 'team') throw new UserError('Team events count in win-loss records but have no titles.');
  }
  const pool: Params = { tour, active_since: o.active_since, country: o.country?.toUpperCase(), min_sample: o.min_sample, limit: o.limit };
  const who = `${o.active_since ? 'AND p.last_match >= $active_since::DATE' : ''} ${o.country ? 'AND p.country = $country' : ''}`;
  const rows = o.stat === 'win_streak' ? await streaks(db, o, pool, who)
    : o.stat === 'titles' || o.stat === 'finals' ? await tournamentCounts(db, o, pool, who)
      : await matchStats(db, o, pool, who);

  const last = rows.at(-1);
  // Players level with the last one listed, left out by the limit.
  const cutTies = last ? Math.max(0, Number(last['rank']) + Number(last['same_value']) - 1 - rows.length) : 0;
  return {
    stat: o.stat,
    unit: def.unit,
    /** Players with a value and enough behind it (for win_streak: null, as its rows are runs). */
    qualified: o.stat === 'win_streak' ? null : Number(rows[0]?.['qualified'] ?? 0),
    min_sample: def.sample ? Number(rows[0]?.['bar'] ?? o.min_sample ?? 0) : null,
    sample_of: def.sample?.what ?? null,
    ties_left_out: cutTies,
    leaders: rows.map(({ qualified: _q, same_value: _s, bar: _b, ...r }) => r),
  };
}

/** How many of the matches the filters allow have the numbers a statistic needs. */
export async function statShare(db: TennisDb, tour: Tour, stat: LeaderStat, filters: MatchFilters) {
  const needs = STATS[stat].needs;
  if (!needs) return null;
  const { where, params } = filterSql({ ...filters, tour_level_only: true, exclude_walkovers: true }, 'neutral');
  const r = await db.one<{ matches: number; with_stats: number }>(`
    SELECT count(*) AS matches, count(*) FILTER (WHERE ${needs}) AS with_stats FROM matches
    WHERE tour = $tour AND ${where.join(' AND ')}`, { ...params, tour });
  return { matches: Number(r?.matches ?? 0), with_stats: Number(r?.with_stats ?? 0) };
}

const PLAYER = 'p.player_id, p.name, p.country';
// Only the columns used: players has its own `matches` and more.
const PLAYERS = '(SELECT player_id, name, country, last_match FROM players)';

async function matchStats(db: TennisDb, o: LeaderOptions, pool: Params, who: string): Promise<Row[]> {
  const def = STATS[o.stat];
  const { where, params } = filterSql({ ...o.filters, tour_level_only: true, exclude_walkovers: true }, 'player');
  where.unshift('tour = $tour');
  const rate = def.unit === '%';
  const dir = o.lowest_first ? 'ASC' : 'DESC';
  return db.all(`
    WITH s AS (
      SELECT player_id, ${STATS_AGG}, sum(ace) FILTER (WHERE ok) AS aces, min(year) AS first_year, max(year) AS last_year
      FROM (${withFlags(where.join(' AND '))}) GROUP BY player_id
    ),
    v AS (
      SELECT ${PLAYER}, ${rate ? `round(${def.value ?? o.stat}, 1)` : def.value ?? o.stat} AS value, ${def.sample?.sql ?? 'matches'} AS sample,
             wins, losses, tiebreaks_won, tiebreaks_lost, deciding_sets_won, deciding_sets_lost, matches_with_stats, first_year, last_year,
             ${o.active_since ? 'true' : 'p.last_match >= $still_playing::DATE'} AS active
      FROM s JOIN ${PLAYERS} p USING (player_id)
      WHERE ${def.value ?? o.stat} IS NOT NULL ${rate ? '' : `AND ${def.value ?? o.stat} > 0`} ${who}
    ),
    b AS (SELECT ${bar(o.min_sample, 'sample')} AS bar)
    SELECT rank() OVER (ORDER BY value ${dir}) AS "rank", v.*, bar,
           count(*) OVER () AS qualified, count(*) OVER (PARTITION BY value) AS same_value
    FROM v, b ${rate ? 'WHERE sample >= bar' : ''}
    ORDER BY value ${dir}, sample ${rate ? 'DESC' : 'ASC'}, name LIMIT $limit`, { ...params, ...pool, still_playing: await stillPlaying(db, pool['tour'] as Tour) });
}

async function tournamentCounts(db: TennisDb, o: LeaderOptions, pool: Params, who: string): Promise<Row[]> {
  const { where, params } = filterSql({ ...o.filters, tour_level_only: true }, 'neutral');
  where.unshift('tour = $tour', "category <> 'team'", 'champion_id IS NOT NULL');
  const t = `SELECT * FROM tournaments WHERE ${where.join(' AND ')}`;
  return db.all(`
    WITH t AS (${t}),
    f AS (SELECT champion_id AS player_id, true AS won, category, year FROM t
          UNION ALL SELECT runner_up_id, false, category, year FROM t),
    s AS (
      SELECT player_id, count(*) FILTER (WHERE won) AS titles, count(*) AS finals, count(*) FILTER (WHERE NOT won) AS finals_lost,
             count(*) FILTER (WHERE won AND category = 'grand_slam') AS grand_slam_titles,
             min(year) FILTER (WHERE won OR $stat = 'finals') AS first_year, max(year) FILTER (WHERE won OR $stat = 'finals') AS last_year
      FROM f GROUP BY player_id
    ),
    v AS (
      SELECT ${PLAYER}, s.* EXCLUDE (player_id), ${o.stat} AS value, p.last_match >= $still_playing::DATE AS active
      FROM s JOIN ${PLAYERS} p USING (player_id) WHERE ${o.stat} > 0 ${who}
    )
    SELECT rank() OVER (ORDER BY value DESC) AS "rank", v.*, count(*) OVER () AS qualified, count(*) OVER (PARTITION BY value) AS same_value
    FROM v ORDER BY value DESC, finals, name LIMIT $limit`,
    { ...params, ...pool, stat: o.stat, still_playing: await stillPlaying(db, pool['tour'] as Tour) });
}

/**
 * Runs of wins among the matches the filters allow. Every row is one run, so
 * a player can appear twice. Matches are in the order Elo rates them (event
 * start, then round); walkovers neither extend nor end a run.
 */
async function streaks(db: TennisDb, o: LeaderOptions, pool: Params, who: string): Promise<Row[]> {
  const { where, params } = filterSql({ ...o.filters, tour_level_only: true, exclude_walkovers: true }, 'player');
  where.unshift('tour = $tour');
  return db.all(`
    WITH m AS (
      SELECT pm.player_id, pm.won, pm.match_id, e.match_order
      FROM (SELECT * FROM player_matches WHERE ${where.join(' AND ')}) pm
      JOIN (SELECT match_id, match_order FROM elo_ratings WHERE tour = $tour AND won) e USING (match_id)
    ),
    g AS (SELECT *, count(*) FILTER (WHERE NOT won) OVER (PARTITION BY player_id ORDER BY match_order) AS run FROM m),
    r AS MATERIALIZED (
      SELECT player_id, run, count(*) FILTER (WHERE won) AS wins, arg_min(match_id, match_order) FILTER (WHERE won) AS first_id,
             arg_max(match_id, match_order) FILTER (WHERE won) AS last_id, any_value(match_id) FILTER (WHERE NOT won) AS loss_id
      FROM g GROUP BY player_id, run
    ),
    v AS (
      SELECT ${PLAYER}, r.run, r.wins AS value, r.first_id, r.last_id, p.last_match >= $still_playing::DATE AS active
      FROM r JOIN ${PLAYERS} p USING (player_id) WHERE r.wins > 0 ${who}
    ),
    top AS (
      SELECT rank() OVER (ORDER BY value DESC) AS "rank", v.*, count(*) OVER () AS qualified, count(*) OVER (PARTITION BY value) AS same_value
      FROM v ORDER BY value DESC, first_id LIMIT $limit
    )
    SELECT top."rank", top.player_id, top.name, top.country, top.value, top.qualified, top.same_value, top.active,
           a.tourney_date AS first_date, a.year AS first_season, a.tourney_name AS first_tournament, a.round AS first_round,
           z.tourney_date AS last_date, z.year AS last_season, z.tourney_name AS last_tournament, z.round AS last_round,
           l.winner_name AS ended_by, l.tourney_name AS ended_tournament, l.year AS ended_season, l.round AS ended_round, l.outcome AS ended_outcome,
           l.match_id IS NULL AS unbroken
    FROM top
    JOIN matches a ON a.match_id = top.first_id
    JOIN matches z ON z.match_id = top.last_id
    LEFT JOIN r n ON n.player_id = top.player_id AND n.run = top.run + 1
    LEFT JOIN matches l ON l.match_id = n.loss_id
    ORDER BY top."rank", first_date, top.name`, { ...params, ...pool, still_playing: await stillPlaying(db, pool['tour'] as Tour) });
}

/** A player counts as still playing with a match in the last 52 weeks of the tour's data. */
export async function stillPlaying(db: TennisDb, tour: Tour): Promise<string> {
  const r = await db.one<{ d: string }>(`SELECT (max(tourney_date) - 364)::DATE AS d FROM matches WHERE tour = $tour`, { tour });
  return String(r?.d);
}
