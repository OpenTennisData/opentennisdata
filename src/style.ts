import type { Params, Row, TennisDb } from './db.js';
import { stillPlaying } from './leaders.js';
import { type MatchFilters, type Tour, filterSql } from './tennis.js';

// How a player plays, from charted matches (charting.ts): the queries behind
// the playing_style tool.
//
// Points were shorter on 1990s grass than on clay today, and players came to
// the net twice as often. So each number is set against the other charted
// matches on the same surface in the same years, the player's own left out,
// and never against one flat tour average.
//
// Only what is a player's own is in here. Each measure was tested by cutting
// the charted matches of every player with 20 or more in two halves at random:
// what one half shows, the other must show too. Rally length, net play, serve
// directions and winners came out alike (correlation 0.8 to 0.96), unforced
// errors and points won by rally length less so (about 0.7), points won at the
// net least (0.4), which the luck margin allows for. Doing better on break
// points or game points than on others did not come back at all, and is not
// here. Nor is a win chance: added to Elo, style did not improve forecasts.

interface Trait {
  label: string;
  /** What the percentage is of. */
  of: string;
  /** Counted, and out of how many, over charted_matches. */
  x: string;
  n: string;
  /** Differences below this many points are within what charters differ among themselves. */
  floor?: number;
}

const DEUCE = 'serve1_deuce_wide + serve1_deuce_body + serve1_deuce_t';
const AD = 'serve1_ad_wide + serve1_ad_body + serve1_ad_t';
// Two people charting the same kind of match differ by about this much, per 100 points.
const JUDGEMENT = 1.5;

export const TRAITS = {
  short_rallies: { label: 'Short points (1 to 3 shots)', of: 'points', x: 'rally_1_3', n: 'points' },
  long_rallies: { label: 'Long points (7 shots or more)', of: 'points', x: 'rally_7_9 + rally_10_plus', n: 'points' },
  short_rallies_won: { label: 'Short points won', of: 'points of 1 to 3 shots', x: 'rally_1_3_won', n: 'rally_1_3' },
  long_rallies_won: { label: 'Long points won', of: 'points of 7 shots or more', x: 'rally_7_9_won + rally_10_plus_won', n: 'rally_7_9 + rally_10_plus' },
  net_points: { label: 'Points at the net', of: 'points', x: 'net_points', n: 'points' },
  net_points_won: { label: 'Net points won', of: 'points at the net', x: 'net_points_won', n: 'net_points' },
  winners: { label: 'Winners, aces included', of: 'points', x: 'winners', n: 'points', floor: JUDGEMENT },
  unforced_errors: { label: 'Unforced errors, double faults included', of: 'points', x: 'unforced_errors', n: 'points', floor: JUDGEMENT },
  forehand_winners: { label: 'Winners off the forehand', of: 'forehand and backhand winners', x: 'forehand_winners', n: 'forehand_winners + backhand_winners' },
  serve_deuce_wide: { label: 'First serves out wide, deuce court', of: 'first serves in, deuce court', x: 'serve1_deuce_wide', n: DEUCE },
  serve_deuce_t: { label: 'First serves down the T, deuce court', of: 'first serves in, deuce court', x: 'serve1_deuce_t', n: DEUCE },
  serve_ad_wide: { label: 'First serves out wide, ad court', of: 'first serves in, ad court', x: 'serve1_ad_wide', n: AD },
  serve_ad_t: { label: 'First serves down the T, ad court', of: 'first serves in, ad court', x: 'serve1_ad_t', n: AD },
  serve_body: { label: 'First serves at the body', of: 'first serves in', x: 'serve1_deuce_body + serve1_ad_body', n: `${DEUCE} + ${AD}` },
} as const satisfies Record<string, Trait>;
export type TraitId = keyof typeof TRAITS;
export const TRAIT_IDS = Object.keys(TRAITS) as [TraitId, ...TraitId[]];

/** Fewer charted matches than this say nothing about how someone plays. */
export const MIN_CHARTED = 10;
const Z = 1.96;
// The yardstick needs this many other matches; with fewer it widens to all surfaces, then to all years.
const ENOUGH = 30;
const ERA = 'CASE WHEN year < 2000 THEN 1 WHEN year < 2010 THEN 2 WHEN year < 2015 THEN 3 WHEN year < 2020 THEN 4 ELSE 5 END';

const COUNTS = [...new Set(Object.values(TRAITS).flatMap(t => `${t.x} + ${t.n}`.split(' + ')))];
/** The same count for the opponent. */
const opp = (sql: string) => sql.replace(/\w+/g, 'o_$&');

/**
 * `v`: per player and trait, over the matches the filters allow, the count, its
 * base, what the yardstick gives, and the sums for the luck margin. Matches
 * count as wholes there: points within one match are alike.
 */
function measured(traits: readonly TraitId[], f: MatchFilters) {
  const { where, params } = filterSql({ ...f, tour_level_only: true, exclude_walkovers: true }, 'player');
  return {
    params,
    sql: `
    c AS (
      SELECT ch.*, pm.surface, ${ERA} AS era, (${where.join(' AND ')}) IS TRUE AS asked
      FROM charted_matches ch JOIN (SELECT * EXCLUDE (tour) FROM player_matches WHERE tour = $tour AND tour_level) pm USING (match_id, player_id, opponent_id)
    ),
    -- Both players of a match side by side: what the match had in all, for leaving it out of the yardstick.
    b AS (SELECT c.*, op.* EXCLUDE (match_id, opponent_id) FROM c JOIN (SELECT match_id, player_id AS opponent_id, ${COUNTS.map(x => `${x} AS o_${x}`).join(', ')} FROM c) op USING (match_id, opponent_id)),
    -- Per player, surface and years: sums enough for everything below, as the yardstick is one number within them.
    g AS (
      SELECT player_id, surface, era, k, sum(x) AS mx, sum(n) AS own_n, sum(ox) AS other_x, sum(orn) AS other_n, count(*) AS m,
             count(*) FILTER (WHERE asked) AS matches, sum(x) FILTER (WHERE asked) AS x, sum(n) FILTER (WHERE asked) AS n,
             sum(x * x) FILTER (WHERE asked) AS xx, sum(x * n) FILTER (WHERE asked) AS xn, sum(n * n) FILTER (WHERE asked) AS nn
      FROM (SELECT player_id, surface, era, asked, unnest([${traits.map(k => `{k: '${k}', x: (${TRAITS[k].x})::DOUBLE, n: (${TRAITS[k].n})::DOUBLE, ox: coalesce(${opp(TRAITS[k].x)}, 0)::DOUBLE, orn: coalesce(${opp(TRAITS[k].n)}, 0)::DOUBLE}`).join(', ')}], recursive := true) FROM b)
      WHERE n > 0 AND x IS NOT NULL GROUP BY player_id, surface, era, k
    ),
    -- Everyone's sums less those of the player's own matches. Every match is in g twice, hence m / 2.
    -- Windows, not joins: the planner misjudges the joins and runs out of memory.
    o AS (
      SELECT player_id, k, surface, matches, x, n, xx, xn, nn,
             sum(mx) OVER s - (mx + other_x) AS sx, sum(own_n) OVER s - (own_n + other_n) AS sn, sum(m) OVER s / 2 - m AS sm,
             sum(mx) OVER y - sum(mx + other_x) OVER py AS yx, sum(own_n) OVER y - sum(own_n + other_n) OVER py AS yn, sum(m) OVER y / 2 - sum(m) OVER py AS ym,
             sum(mx) OVER a - sum(mx + other_x) OVER pa AS ax, sum(own_n) OVER a - sum(own_n + other_n) OVER pa AS an
      FROM g WINDOW s AS (PARTITION BY k, surface, era), y AS (PARTITION BY k, era), a AS (PARTITION BY k),
        py AS (PARTITION BY player_id, k, era), pa AS (PARTITION BY player_id, k)
    ),
    e AS (
      SELECT *, CASE WHEN sm >= ${ENOUGH} AND surface IS NOT NULL THEN sx / sn WHEN ym >= ${ENOUGH} THEN yx / yn WHEN an > 0 THEN ax / an END AS rate
      FROM o WHERE matches > 0
    ),
    v AS (
      SELECT player_id, k, sum(matches) AS matches, sum(x) AS x, sum(n) AS n, sum(n * rate) AS expected, sum(x - n * rate) / sum(n) AS diff,
             sum(xx - 2 * rate * xn + rate * rate * nn) AS dd, sum(xn - rate * nn) AS dn, sum(nn) AS nn
      FROM e WHERE rate IS NOT NULL GROUP BY player_id, k
    )`,
  };
}

export interface StyleRow extends Row {
  trait: TraitId; label: string; of: string; count: number; total: number; charted_matches: number; pct: number;
  others_pct: number; difference: number; luck_margin: number | null;
  verdict: 'higher' | 'lower' | 'like_others' | 'too_few';
  /** Share of the tour's players with enough charted matches whose difference is smaller. */
  higher_than_pct_of_players: number | null;
}

const round1 = (x: number) => Math.round(x * 10) / 10 || 0;

export function judgeTrait(k: TraitId, r: { matches: number; x: number; n: number; expected: number; dd: number; dn: number; nn: number }): Omit<StyleRow, 'higher_than_pct_of_players'> {
  const { label, of }: Trait = TRAITS[k];
  const floor = (TRAITS[k] as Trait).floor ?? 0;
  const d = (r.x - r.expected) / r.n;
  const spread = Math.max(0, r.dd - 2 * d * r.dn + d * d * r.nn);
  const luck = r.matches > 1 ? (100 * Z * Math.sqrt((spread * r.matches) / (r.matches - 1))) / r.n : null;
  const pct = round1((100 * r.x) / r.n), others = round1((100 * r.expected) / r.n);
  const verdict = r.matches < MIN_CHARTED || luck === null ? 'too_few' : Math.abs(100 * d) <= Math.max(luck, floor) ? 'like_others' : d > 0 ? 'higher' : 'lower';
  return {
    trait: k, label, of, count: r.x, total: r.n, charted_matches: r.matches, pct, others_pct: others,
    difference: round1(pct - others), // of the rounded figures, so the three quoted add up
    luck_margin: luck === null ? null : round1(Math.max(luck, floor)), verdict,
  } as Omit<StyleRow, 'higher_than_pct_of_players'>;
}

const numbers = (r: Row) => ({
  matches: Number(r['matches']), x: Number(r['x']), n: Number(r['n']), expected: Number(r['expected']),
  dd: Number(r['dd']), dn: Number(r['dn']), nn: Number(r['nn']),
});

/** Whether the open database holds charted matches at all: copies built without them do not. */
export const hasCharting = (meta: Record<string, string>) => !!meta['charting'];

/** One player, or two of the same tour, on the same matches-allowed filters. */
export async function playingStyle(db: TennisDb, tour: Tour, ids: string[], filters: MatchFilters, traits: readonly TraitId[]) {
  const s = measured(traits, filters);
  const who: Params = Object.fromEntries(ids.map((id, i) => [`p${i}`, id]));
  const list = ids.map((_, i) => `$p${i}`).join(', ');
  const pm = filterSql({ ...filters, tour_level_only: true, exclude_walkovers: true }, 'player');
  const [rows, spans] = await Promise.all([
    db.all(`
      WITH ${s.sql},
      pool AS (SELECT * FROM v WHERE matches >= ${MIN_CHARTED})
      SELECT v.*, (SELECT count(*) FROM pool WHERE pool.k = v.k AND pool.player_id <> v.player_id) AS others,
             (SELECT count(*) FROM pool WHERE pool.k = v.k AND pool.player_id <> v.player_id AND pool.diff < v.diff) AS lower
      FROM v WHERE player_id IN (${list})`, { ...s.params, ...who, tour }),
    db.all(`
      SELECT player_id, count(*) AS played, count(*) FILTER (WHERE won) AS wins, count(ch.match_id) AS charted, count(ch.match_id) FILTER (WHERE won) AS charted_wins,
             min(played_on) AS first_charted, max(played_on) AS last_charted, sum(ch.points) AS points
      FROM (SELECT * FROM player_matches WHERE player_id IN (${list}) AND ${pm.where.join(' AND ')}) pm
      LEFT JOIN (SELECT match_id, player_id, played_on, points FROM charted_matches) ch USING (match_id, player_id) GROUP BY player_id`, { ...pm.params, ...who }),
  ]);
  return ids.map(id => {
    const span = spans.find(r => r['player_id'] === id);
    const win = (won: unknown, all: unknown) => (Number(all ?? 0) ? round1((100 * Number(won)) / Number(all)) : null);
    return {
      player_id: id,
      matches: Number(span?.['played'] ?? 0), charted_matches: Number(span?.['charted'] ?? 0), charted_points: Number(span?.['points'] ?? 0),
      win_pct: win(span?.['wins'], span?.['played']), win_pct_charted: win(span?.['charted_wins'], span?.['charted']),
      first_charted: (span?.['first_charted'] as string | null) ?? null, last_charted: (span?.['last_charted'] as string | null) ?? null,
      traits: traits.flatMap((k): StyleRow[] => {
        const r = rows.find(x => x['player_id'] === id && x['k'] === k);
        if (!r) return [];
        const row = judgeTrait(k, numbers(r)), others = Number(r['others']);
        return [{ ...row, higher_than_pct_of_players: row.verdict === 'too_few' || others < 20 ? null : Math.floor((100 * Number(r['lower'])) / others) } as StyleRow];
      }),
      compared_with_players: Math.max(0, ...rows.filter(r => r['player_id'] === id).map(r => Number(r['others']))),
    };
  });
}

/** A tour: who has most (or least) of one trait. */
export async function styleLeaders(db: TennisDb, tour: Tour, o: {
  trait: TraitId; filters: MatchFilters; min_matches?: number; active_only?: boolean; lowest_first?: boolean; limit: number;
}) {
  const s = measured([o.trait], o.filters);
  const min = Math.max(MIN_CHARTED, o.min_matches ?? MIN_CHARTED);
  const dir = o.lowest_first ? 'ASC' : 'DESC';
  const rows = await db.all(`
    WITH ${s.sql}
    SELECT v.*, p.name, p.country, p.last_match >= $still_playing::DATE AS active, count(*) OVER () AS qualified
    FROM v JOIN (SELECT player_id, name, country, last_match FROM players) p USING (player_id)
    WHERE matches >= $min ${o.active_only ? 'AND p.last_match >= $still_playing::DATE' : ''}
    ORDER BY x / n ${dir}, name LIMIT $limit`, { ...s.params, tour, min, limit: o.limit, still_playing: await stillPlaying(db, tour) });
  return {
    trait: o.trait, label: TRAITS[o.trait].label, of: TRAITS[o.trait].of, min_matches: min, qualified: Number(rows[0]?.['qualified'] ?? 0),
    leaders: rows.map((r, i) => {
      const { trait: _t, label: _l, of: _o, ...row } = judgeTrait(o.trait, numbers(r));
      return { rank: i + 1, player_id: r['player_id'], name: r['name'], country: r['country'], active: r['active'], ...row } as Row;
    }),
  };
}
