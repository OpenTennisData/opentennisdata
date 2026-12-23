import type { Params, Row, TennisDb } from './db.js';
import { bar, stillPlaying } from './leaders.js';
import { type MatchFilters, type Tour, filterSql } from './tennis.js';

// Results in tight situations, read against what was to be expected: the
// queries behind the pressure tool.
//
// A strong player wins more tie-breaks than a weak one without being any
// better under pressure. So each result is set against a yardstick:
//
// 1. The player's own level: the pre-match Elo chance of each match, shifted
//    by how much the player beat (or fell short of) those chances over all the
//    matches asked about. The greats beat Elo everywhere, not only in tight
//    spots: without the shift, that would pass for nerve. The opponent's chance
//    is shifted the same way, by their career: finals mostly pair two players
//    who beat Elo, and allowing for one of them only would make every regular
//    finalist look weak there.
// 2. Tie-breaks, sets, comebacks, finals: how often tour players with that
//    chance came through the same situation, over all years. (A 90% favourite
//    wins about 69% of the tie-breaks they get into.)
// 3. Break points: how often tour players save break points in matches where
//    they win the same share of their serve points.
//
// Then the gap is set against luck: 1.96 standard errors, the range 95 in 100
// players of exactly expected strength would land in.

export const SITUATIONS = {
  tiebreaks: 'Tie-breaks',
  deciding_sets: 'Deciding sets',
  after_losing_first_set: 'Matches after losing the first set',
  after_winning_first_set: 'Matches after winning the first set',
  after_two_sets_down: 'Best of 5 after losing the first two sets',
  finals: 'Finals',
  break_points_saved: 'Break points saved',
  break_points_converted: 'Break points converted',
} as const;
export type Situation = keyof typeof SITUATIONS;
export const SITUATION_IDS = Object.keys(SITUATIONS) as [Situation, ...Situation[]];
const isBreakPoint = (s: Situation) => s === 'break_points_saved' || s === 'break_points_converted';

// Won / lost columns per situation, on a row for one player in one match.
const COLS: Partial<Record<Situation, [won: string, lost: string]>> = {
  tiebreaks: ['tb_won', 'tb_lost'],
  deciding_sets: ['(decider AND won)::INT', '(decider AND NOT won)::INT'],
  after_losing_first_set: ['(NOT set1 AND won)::INT', '(NOT set1 AND NOT won)::INT'],
  after_winning_first_set: ['(set1 AND won)::INT', '(set1 AND NOT won)::INT'],
  after_two_sets_down: ['(two_down AND won)::INT', '(two_down AND NOT won)::INT'],
  finals: ['(final AND won)::INT', '(final AND NOT won)::INT'],
};
const MATCH_SITUATIONS = Object.keys(COLS) as Situation[];

const Z = 1.96;
/** A verdict needs this many results, and this many expected wins and losses:
 *  below that the luck margin is not a fair one. */
export const MIN_VERDICT = 20;
const MIN_EXPECTED = 5;
// Weight of "no shift" in a player's own level, in units of p(1 - p): about 70
// matches' worth, so a short window does not swing it.
const LEVEL_PRIOR = 16;
// The yardstick comes from players with at least this many tour matches. Elo
// overrates newcomers (under 20 matches, ATP: 7% won after losing the first set,
// where others with the same rating win 14%), and counting them would make every
// regular look like a specialist in comebacks.
const ESTABLISHED = 50;

/**
 * One row per player per match, with the pre-match Elo chance and how the
 * sets went. The first sets count only in matches played to the end: a
 * retirement is not a comeback.
 */
function sides(f: MatchFilters, extra = '') {
  const { where, params } = filterSql({ ...f, tour_level_only: true, exclude_walkovers: true, opponent_rank_max: undefined }, 'neutral');
  if (f.opponent_rank_max) params['opp_rank_max'] = f.opponent_rank_max;
  const side = (won: boolean) => {
    const [me, op, m, o] = won ? ['winner', 'loser', 'w', 'l'] : ['loser', 'winner', 'l', 'w'];
    return `SELECT ${me}_id AS player_id, ${op}_id AS opp_id, ${won} AS won, bo, ${won ? 'p' : '1 - p'} AS chance, ${m}_tiebreaks AS tb_won, ${o}_tiebreaks AS tb_lost,
      decider, ${won ? 's1' : 'NOT s1'} AS set1, bo = 5 AND ${won ? 'NOT s1 AND NOT s2' : 's1 AND s2'} AS two_down, final
      FROM m ${f.opponent_rank_max ? `WHERE ${op}_rank <= $opp_rank_max` : ''}`;
  };
  return {
    params,
    sql: `
    m AS (
      SELECT winner_id, loser_id, winner_rank, loser_rank, coalesce(best_of, 3) AS bo, e.p, w_tiebreaks, l_tiebreaks,
             coalesce(deciding_set, false) AS decider,
             CASE WHEN outcome = 'completed' THEN sets[1].winner_games > sets[1].loser_games END AS s1,
             CASE WHEN outcome = 'completed' THEN sets[2].winner_games > sets[2].loser_games END AS s2,
             round = 'F' AND category <> 'team' AS final
      FROM (SELECT * FROM matches WHERE tour = $tour AND ${where.join(' AND ')} ${extra}) mm
      JOIN (SELECT match_id, forecast_win_prob AS p FROM elo_ratings WHERE tour = $tour AND won) e USING (match_id)
      WHERE e.p IS NOT NULL
    ),
    sides AS (${side(true)} UNION ALL ${side(false)})`,
  };
}

/** `own`: each row's chance moved to both players' own levels, one step each on
 *  the logit scale. The opponent's comes from their career against their Elo
 *  chances; the player's from these same rows, once the opponents' is in.
 *  (elo_ratings holds exactly the tour-level matches that were played.) */
const OWN_LEVEL = `
    career AS (
      SELECT player_id, sum(won::INT - forecast_win_prob) / (sum(forecast_win_prob * (1 - forecast_win_prob)) + ${LEVEL_PRIOR}) AS edge
      FROM elo_ratings WHERE tour = $tour AND forecast_win_prob IS NOT NULL GROUP BY player_id
    ),
    met AS (
      SELECT s.*, 1 / (1 + (1 - c) / c * exp(coalesce(edge, 0))) AS c2
      FROM (SELECT *, least(greatest(chance, 0.001), 0.999) AS c FROM sides) s LEFT JOIN career ON career.player_id = opp_id
    ),
    lvl AS (
      SELECT player_id, count(*) AS matches, sum(won::INT) AS wins, sum(chance) AS elo_wins,
             (sum(won::INT) - sum(c2)) / (sum(c2 * (1 - c2)) + ${LEVEL_PRIOR}) AS edge
      FROM met GROUP BY player_id
    ),
    own AS (
      SELECT met.* REPLACE (1 / (1 + (1 - c2) / c2 * exp(-edge)) AS chance) FROM met JOIN lvl USING (player_id)
    )`;

// Chances in steps of 5 points, the two ends pooled.
const BUCKET = 'least(greatest(floor(chance * 20), 1), 18)::INT';
// Share of serve points won, in steps of 2 points.
const SERVE_BUCKET = (won: string, played: string) => `least(greatest(floor(50.0 * (${won}) / ${played}), 15), 42)::INT`;

type Grid = Map<string, number>;

/** The nearest step with enough results behind it, own best-of first, then best of 3. */
function fill(counts: Map<string, [won: number, n: number]>, bos: number[], from: number, to: number, enough: number): Grid {
  const grid: Grid = new Map();
  const near = (bo: number, b: number) => {
    for (let d = 0; d <= to - from; d++) {
      const hit = [counts.get(`${bo}:${b - d}`), counts.get(`${bo}:${b + d}`)].filter(x => x && x[1] >= enough) as [number, number][];
      if (hit.length) return hit.reduce((s, x) => s + x[0], 0) / hit.reduce((s, x) => s + x[1], 0);
    }
    return undefined;
  };
  for (const bo of bos) for (let b = from; b <= to; b++) grid.set(`${bo}:${b}`, near(bo, b) ?? near(3, b) ?? 0.5);
  return grid;
}

/** The yardstick: per situation, how often established tour players came through, by best-of and Elo chance. */
async function matchGrids(db: TennisDb, tour: Tour): Promise<Map<Situation, Grid>> {
  const s = sides({});
  const rows = await db.all(`
    WITH ${s.sql}
    SELECT bo, ${BUCKET} AS b, ${MATCH_SITUATIONS.map(k => `sum(${COLS[k]![0]}) AS ${k}_won, sum(${COLS[k]![1]}) AS ${k}_lost`).join(', ')}
    FROM sides SEMI JOIN (
      SELECT player_id FROM elo_ratings WHERE tour = $tour AND forecast_win_prob IS NOT NULL GROUP BY 1 HAVING count(*) >= ${ESTABLISHED}
    ) USING (player_id) GROUP BY 1, 2 ORDER BY 1, 2`, { ...s.params, tour });
  return new Map(MATCH_SITUATIONS.map(k => {
    const counts = new Map(rows.map(r => {
      const won = Number(r[`${k}_won`] ?? 0), lost = Number(r[`${k}_lost`] ?? 0);
      return [`${r['bo']}:${r['b']}`, [won, won + lost]] as [string, [number, number]];
    }));
    return [k, fill(counts, [1, 3, 5], 1, 18, 50)];
  }));
}

const BP_OK = 'has_stats AND bp_faced IS NOT NULL AND bp_saved IS NOT NULL AND opp_bp_faced IS NOT NULL AND opp_bp_saved IS NOT NULL';

/** The break-point yardstick: share saved, by the share of serve points won in the match. */
async function breakPointGrid(db: TennisDb, tour: Tour): Promise<Grid> {
  const rows = await db.all(`
    SELECT ${SERVE_BUCKET('first_won + second_won', 'svpt')} AS b, sum(bp_saved) AS saved, sum(bp_faced) AS faced
    FROM player_matches WHERE tour = $tour AND tour_level AND outcome <> 'walkover' AND ${BP_OK} GROUP BY 1 ORDER BY 1`, { tour });
  return fill(new Map(rows.map(r => [`3:${r['b']}`, [Number(r['saved']), Number(r['faced'])]])), [3], 15, 42, 500);
}

export interface PressureRow extends Row {
  situation: Situation; label: string; won: number; lost: number; total: number; pct: number | null;
  expected_pct: number | null; difference: number | null; luck_margin: number | null;
  verdict: 'above' | 'below' | 'within_luck' | 'too_few' | 'none';
}

const round1 = (x: number) => Math.round(x * 10) / 10;

/** Won and lost, what was expected, and its variance -> the row an answer quotes. */
export function judge(situation: Situation, won: number, total: number, expected: number, variance: number): PressureRow {
  const base = { situation, label: SITUATIONS[situation], won, lost: total - won, total };
  if (!total) return { ...base, pct: null, expected_pct: null, difference: null, luck_margin: null, verdict: 'none' };
  const margin = Z * Math.sqrt(variance);
  const pct = round1((100 * won) / total), exp = round1((100 * expected) / total);
  return {
    ...base, pct, expected_pct: exp,
    difference: round1(pct - exp), // of the rounded figures, so the three quoted add up
    luck_margin: round1((100 * margin) / total),
    verdict: total < MIN_VERDICT || Math.min(expected, total - expected) < MIN_EXPECTED ? 'too_few' : Math.abs(won - expected) <= margin ? 'within_luck' : won > expected ? 'above' : 'below',
  };
}

/** One player: every situation against its yardstick. */
export async function pressureProfile(db: TennisDb, pid: string, tour: Tour, filters: MatchFilters) {
  const s = sides(filters, 'AND (winner_id = $pid OR loser_id = $pid)');
  const pm = filterSql({ ...filters, tour_level_only: true, exclude_walkovers: true }, 'player');
  const [grids, bpGrid, rows, level, bps, span] = await Promise.all([
    matchGrids(db, tour),
    breakPointGrid(db, tour),
    db.all(`WITH ${s.sql}, ${OWN_LEVEL}
      SELECT bo, ${BUCKET} AS b, ${MATCH_SITUATIONS.map(k => `sum(${COLS[k]![0]}) AS ${k}_won, sum(${COLS[k]![1]}) AS ${k}_lost`).join(', ')}
      FROM own WHERE player_id = $pid GROUP BY 1, 2`, { ...s.params, tour, pid }),
    db.one(`WITH ${s.sql}, ${OWN_LEVEL} SELECT matches, wins, elo_wins FROM lvl WHERE player_id = $pid`, { ...s.params, tour, pid }),
    db.all(`
      WITH x AS (SELECT * FROM player_matches WHERE player_id = $pid AND ${pm.where.join(' AND ')} AND ${BP_OK})
      SELECT 'break_points_saved' AS situation, ${SERVE_BUCKET('first_won + second_won', 'svpt')} AS b, sum(bp_saved) AS won, sum(bp_faced) AS n FROM x GROUP BY 1, 2
      UNION ALL
      SELECT 'break_points_converted', ${SERVE_BUCKET('opp_first_won + opp_second_won', 'opp_svpt')}, sum(opp_bp_faced - opp_bp_saved), sum(opp_bp_faced) FROM x GROUP BY 1, 2`,
      { ...pm.params, pid }),
    db.one(`SELECT count(*) AS matches, count(*) FILTER (WHERE ${BP_OK}) AS matches_with_break_points,
              min(tourney_date) AS first_date, max(tourney_date) AS last_date
            FROM player_matches WHERE player_id = $pid AND ${pm.where.join(' AND ')}`, { ...pm.params, pid }),
  ]);
  const total = (k: Situation, parts: { won: number; n: number; rate: number }[]) => {
    const t = parts.reduce((a, x) => ({ won: a.won + x.won, n: a.n + x.n, e: a.e + x.n * x.rate, v: a.v + x.n * x.rate * (1 - x.rate) }), { won: 0, n: 0, e: 0, v: 0 });
    return judge(k, t.won, t.n, t.e, t.v);
  };
  const situations = SITUATION_IDS.map(k => {
    if (isBreakPoint(k)) {
      return total(k, bps.filter(r => r['situation'] === k).map(r => {
        const saved = bpGrid.get(`3:${r['b']}`)!;
        return { won: Number(r['won']), n: Number(r['n']), rate: k === 'break_points_saved' ? saved : 1 - saved };
      }));
    }
    const grid = grids.get(k)!;
    return total(k, rows.map(r => {
      const won = Number(r[`${k}_won`] ?? 0), lost = Number(r[`${k}_lost`] ?? 0);
      return { won, n: won + lost, rate: grid.get(`${r['bo']}:${r['b']}`) ?? 0.5 };
    }));
  });
  const played = Number(level?.['matches'] ?? 0), wins = Number(level?.['wins'] ?? 0);
  return {
    // The player's level in these matches: what everything below is read against.
    level: {
      wins, losses: played - wins, win_pct: played ? round1((100 * wins) / played) : null,
      elo_expected_pct: played ? round1((100 * Number(level?.['elo_wins'] ?? 0)) / played) : null,
    },
    situations, matches: Number(span?.['matches'] ?? 0), matches_with_break_points: Number(span?.['matches_with_break_points'] ?? 0),
    first_date: (span?.['first_date'] as string | null) ?? null, last_date: (span?.['last_date'] as string | null) ?? null };
}

/** A tour: who is furthest from expectation in one situation, and whether that is more than luck. */
export async function pressureLeaders(db: TennisDb, tour: Tour, o: {
  situation: Situation; filters: MatchFilters; min_sample?: number; active_only?: boolean; lowest_first?: boolean; limit: number;
}) {
  const bp = isBreakPoint(o.situation);
  const grid = bp ? await breakPointGrid(db, tour) : (await matchGrids(db, tour)).get(o.situation)!;
  // Numbers from this database's own grid, never from the caller.
  const values = [...grid].map(([k, rate]) => `(${k.replace(':', ', ')}, ${(o.situation === 'break_points_converted' ? 1 - rate : rate).toFixed(5)}::DOUBLE)`).join(', ');
  const params: Params = { tour, min_sample: o.min_sample, limit: o.limit, still_playing: await stillPlaying(db, tour) };
  let source: string;
  if (bp) {
    const { where, params: p } = filterSql({ ...o.filters, tour_level_only: true, exclude_walkovers: true }, 'player');
    Object.assign(params, p);
    const [b, won, n] = o.situation === 'break_points_saved'
      ? [SERVE_BUCKET('first_won + second_won', 'svpt'), 'bp_saved', 'bp_faced']
      : [SERVE_BUCKET('opp_first_won + opp_second_won', 'opp_svpt'), 'opp_bp_faced - opp_bp_saved', 'opp_bp_faced'];
    source = `x AS (SELECT player_id, 3 AS bo, ${b} AS b, ${won} AS w, ${n} AS n FROM player_matches WHERE tour = $tour AND ${where.join(' AND ')} AND ${BP_OK})`;
  } else {
    const s = sides(o.filters);
    Object.assign(params, s.params);
    const [won, lost] = COLS[o.situation]!;
    source = `${s.sql}, ${OWN_LEVEL}, x AS (SELECT player_id, bo, ${BUCKET} AS b, coalesce(${won}, 0) AS w, coalesce(${won}, 0) + coalesce(${lost}, 0) AS n FROM own)`;
  }
  const rows = await db.all(`
    WITH ${source},
    grid(bo, b, rate) AS (VALUES ${values}),
    s AS (
      SELECT player_id, sum(w) AS won, sum(n) AS total, sum(n * rate) AS expected, sum(n * rate * (1 - rate)) AS variance
      FROM x JOIN grid USING (bo, b) WHERE n > 0 GROUP BY player_id
    ),
    v AS (
      SELECT p.player_id, p.name, p.country, p.last_match >= $still_playing::DATE AS active, s.* EXCLUDE (player_id),
             (won - expected) / sqrt(variance) AS z
      FROM s JOIN players p USING (player_id) WHERE variance > 0 ${o.active_only ? 'AND p.last_match >= $still_playing::DATE' : ''}
    ),
    b AS (SELECT ${bar(o.min_sample, 'total')} AS bar)
    SELECT v.*, bar, count(*) OVER () AS qualified, count(*) FILTER (WHERE z > ${Z}) OVER () AS above,
           count(*) FILTER (WHERE z < -${Z}) OVER () AS below, stddev_pop(z) OVER () AS spread, avg(z) OVER () AS centre
    FROM v, b WHERE total >= greatest(bar, ${MIN_VERDICT}) AND least(expected, total - expected) >= ${MIN_EXPECTED}
    ORDER BY z ${o.lowest_first ? 'ASC' : 'DESC'}, name LIMIT $limit`, params);
  const first = rows[0];
  const qualified = Number(first?.['qualified'] ?? 0);
  return {
    situation: o.situation, label: SITUATIONS[o.situation], qualified,
    min_sample: Math.max(MIN_VERDICT, Number(first?.['bar'] ?? o.min_sample ?? 0)),
    beyond_luck: { above: Number(first?.['above'] ?? 0), below: Number(first?.['below'] ?? 0), each_by_chance_alone: round1(qualified * 0.025) },
    centre: first ? Math.round(Number(first['centre']) * 100) / 100 : null,
    /** 1 = the players differ no more than luck alone would make them. */
    spread_vs_luck: first && first['spread'] !== null ? Math.round(Number(first['spread']) * 100) / 100 : null,
    leaders: rows.map((r, i) => {
      const { label: _l, situation: _s, ...j } = judge(o.situation, Number(r['won']), Number(r['total']), Number(r['expected']), Number(r['variance']));
      return { rank: i + 1, player_id: r['player_id'], name: r['name'], country: r['country'], active: r['active'], ...j } as Row;
    }),
  };
}
