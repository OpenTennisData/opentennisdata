import type { DuckDBConnection } from '@duckdb/node-api';

// Serve statistics that cannot belong to the score beside them. A handful of
// source rows hold only the first games of a match (Dubai 2023: 14 points for
// a 6-4 7-6 win), and every rate worked out from them is wrong.
//
// Only what is impossible counts, never what is merely unusual: a game takes
// at least 4 points, a tiebreak at least 7 (more when its points are written),
// and nobody wins more first-serve points than they had first serves in.
//
// All of it reads the columns of `matches`.

const TIEBREAKS = 'len([s FOR s IN sets IF s.tiebreak])';
const TIEBREAK_POINTS = `coalesce(list_sum([CASE
  WHEN s.match_tiebreak THEN s.winner_games + s.loser_games
  WHEN s.tiebreak THEN coalesce(s.tiebreak_points, 0) + greatest(7, coalesce(s.tiebreak_points, 0) + 2)
  ELSE 0 END FOR s IN sets]), 0)`;

/** The fewest points the score can have taken. */
export const MIN_POINTS = `(4 * (w_games + l_games - ${TIEBREAKS}) + ${TIEBREAK_POINTS})`;
/** The fewest points either player can have served: they take turns, game by game, tiebreaks included. */
export const MIN_SERVED = `(4 * ((w_games + l_games) // 2 - ${TIEBREAKS}))`;

const STATS = ['w', 'l'].flatMap(s => ['ace', 'df', 'svpt', '1stIn', '1stWon', '2ndWon', 'SvGms', 'bpSaved', 'bpFaced'].map(c => `${s}_${c}`));

const IMPOSSIBLE = `has_stats AND (
  -- A match cut short can have a score that is a game out: only finished ones are held to it.
  (outcome = 'completed' AND (w_svpt + l_svpt < ${MIN_POINTS} OR least(w_svpt, l_svpt) < ${MIN_SERVED}))
  OR ${['w', 'l'].map(s => `${s}_1stIn > ${s}_svpt OR ${s}_1stWon > ${s}_1stIn OR ${s}_2ndWon > ${s}_svpt - ${s}_1stIn`).join(' OR ')})`;

export interface LeftOut { matches: number; match_ids: string[] }

/** Empties the serve statistics of every match where they are impossible: missing, not wrong. */
export async function dropImpossibleStats(c: DuckDBConnection): Promise<LeftOut> {
  const ids = (await c.runAndReadAll(`SELECT match_id FROM matches WHERE ${IMPOSSIBLE} ORDER BY match_id`)).getRows().map(r => String(r[0]));
  if (ids.length) {
    await c.run(`UPDATE matches SET ${STATS.map(x => `"${x}" = NULL`).join(', ')}, stats_source = NULL, has_stats = false, has_game_stats = false
      WHERE ${IMPOSSIBLE}`);
  }
  return { matches: ids.length, match_ids: ids };
}
