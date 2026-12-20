import { closeSync, openSync, writeSync } from 'node:fs';
import type { DuckDBConnection } from '@duckdb/node-api';

/**
 * Open Elo ratings, computed from the matches table, overall and per surface.
 *
 * The method is the one Jeff Sackmann (Tennis Abstract) and FiveThirtyEight
 * published for tennis, so the numbers are comparable in spirit to theirs,
 * but this is our own code and our own table (it will not match theirs to the
 * point: they also rate Challenger and qualifying matches).
 *
 *   expected = 1 / (1 + 10^((opponent - player) / 400))
 *   K        = 250 / (matches_played + 5)^0.4      (new players move fast, veterans slowly)
 *   K        × 1.1 at Grand Slams
 *   rating  += K × (result − expected)
 *
 * Everyone starts at 1500. The surface rating is a separate rating with its
 * own match count, updated only by matches on that surface. Walkovers are not
 * matches and are skipped; retirements and defaults count as played. Next Gen
 * Finals (different scoring) and other non-tour events are skipped. There is
 * no decay for inactivity: a player's rating after a long layoff is the one
 * they left with.
 *
 * Forecasts are calibrated after the ratings are built (calibrateElo): raw Elo
 * expectations are too sure of the favourite in best-of-3 matches. For each
 * tour and best-of, a factor k is fitted by log loss on completed matches
 * between established players (20+ rated matches each), on the rating gap
 * used for forecasts: half overall, half surface gap ("blend"), and the
 * overall gap alone ("overall"). The forecast is 1 / (1 + 10^(-k × gap / 400)).
 *
 * One row per player per match: the ratings before and after it, the raw
 * expectation the update used (win_prob, surface_win_prob), and the calibrated
 * pre-match forecast (forecast_win_prob). The rating "on a date" is the
 * last row on or before it. Dates are tournament start dates, so every match
 * of an event shares one date: order by date, then match_order.
 */
export const ELO_PARAMS = {
  initial: 1500,
  k_numerator: 250,
  k_offset: 5,
  k_shape: 0.4,
  grand_slam_multiplier: 1.1,
  skipped: 'walkovers; category other (Next Gen Finals)',
  surfaces: ['Hard', 'Clay', 'Grass', 'Carpet'],
};

interface Rating { elo: number; n: number }
interface PlayerState { all: Rating; surface: Record<string, Rating> }

const expected = (a: number, b: number) => 1 / (1 + Math.pow(10, (b - a) / 400));
const kFactor = (n: number) => ELO_PARAMS.k_numerator / Math.pow(n + ELO_PARAMS.k_offset, ELO_PARAMS.k_shape);
const r1 = (x: number) => Math.round(x * 10) / 10;
const r4 = (x: number) => Math.round(x * 10000) / 10000;

export async function buildElo(c: DuckDBConnection, scratchCsv: string): Promise<number> {
  const reader = await c.runAndReadAll(`
    SELECT match_id, tour, tourney_date::VARCHAR AS d, surface, category, winner_id, loser_id
    FROM matches
    WHERE outcome <> 'walkover' AND category <> 'other'
    ORDER BY tour, tourney_date, tourney_id, round_order, match_num, match_id`);
  const rows = reader.getRowObjectsJS() as {
    match_id: string; tour: string; d: string; surface: string | null; category: string; winner_id: string; loser_id: string;
  }[];

  const state = new Map<string, PlayerState>();
  const get = (id: string) => {
    let s = state.get(id);
    if (!s) { s = { all: { elo: ELO_PARAMS.initial, n: 0 }, surface: {} }; state.set(id, s); }
    return s;
  };
  const surf = (s: PlayerState, name: string) => (s.surface[name] ??= { elo: ELO_PARAMS.initial, n: 0 });

  const fd = openSync(scratchCsv, 'w');
  let buf: string[] = [];
  const flush = () => { if (buf.length) { writeSync(fd, buf.join('')); buf = []; } };
  writeSync(fd, 'player_id,tour,date,match_order,match_id,surface,opponent_id,won,elo_before,elo_after,opponent_elo_before,win_prob,' +
    'surface_elo_before,surface_elo_after,opponent_surface_elo_before,surface_win_prob,matches_played,surface_matches_played\n');
  let order = 0;
  let written = 0;
  const csv = (v: string | number | boolean | null) => (v === null ? '' : typeof v === 'string' ? `"${v.replace(/"/g, '""')}"` : String(v));

  for (const m of rows) {
    order++;
    const w = get(m.winner_id), l = get(m.loser_id);
    const mult = m.category === 'grand_slam' ? ELO_PARAMS.grand_slam_multiplier : 1;

    const ew = expected(w.all.elo, l.all.elo);
    const wBefore = w.all.elo, lBefore = l.all.elo;
    w.all.elo += kFactor(w.all.n) * mult * (1 - ew);
    l.all.elo += kFactor(l.all.n) * mult * (0 - (1 - ew));
    w.all.n++; l.all.n++;

    let ws: Rating | null = null, ls: Rating | null = null;
    let wsBefore: number | null = null, lsBefore: number | null = null, esw: number | null = null;
    if (m.surface && ELO_PARAMS.surfaces.includes(m.surface)) {
      ws = surf(w, m.surface); ls = surf(l, m.surface);
      wsBefore = ws.elo; lsBefore = ls.elo;
      esw = expected(ws.elo, ls.elo);
      ws.elo += kFactor(ws.n) * mult * (1 - esw);
      ls.elo += kFactor(ls.n) * mult * (0 - (1 - esw));
      ws.n++; ls.n++;
    }

    const row = (id: string, opp: string, won: boolean, before: number, after: number, oppBefore: number, p: number,
      sb: number | null, sa: number | null, osb: number | null, sp: number | null, n: number, sn: number | null) =>
      [csv(id), m.tour, m.d, order, csv(m.match_id), csv(m.surface), csv(opp), won, r1(before), r1(after), r1(oppBefore), r4(p),
        sb === null ? '' : r1(sb), sa === null ? '' : r1(sa), osb === null ? '' : r1(osb), sp === null ? '' : r4(sp), n, sn ?? ''].join(',') + '\n';

    buf.push(row(m.winner_id, m.loser_id, true, wBefore, w.all.elo, lBefore, ew,
      wsBefore, ws?.elo ?? null, lsBefore, esw, w.all.n, ws?.n ?? null));
    buf.push(row(m.loser_id, m.winner_id, false, lBefore, l.all.elo, wBefore, 1 - ew,
      lsBefore, ls?.elo ?? null, wsBefore, esw === null ? null : 1 - esw, l.all.n, ls?.n ?? null));
    written += 2;
    if (buf.length >= 20000) flush();
  }
  flush();
  closeSync(fd);

  await c.run(`
    CREATE TABLE elo_ratings AS
    SELECT * REPLACE (date::DATE AS date)
    FROM read_csv('${scratchCsv.replaceAll("'", "''")}', header = true, columns = {
      'player_id': 'VARCHAR', 'tour': 'VARCHAR', 'date': 'VARCHAR', 'match_order': 'INTEGER', 'match_id': 'VARCHAR',
      'surface': 'VARCHAR', 'opponent_id': 'VARCHAR', 'won': 'BOOLEAN',
      'elo_before': 'DOUBLE', 'elo_after': 'DOUBLE', 'opponent_elo_before': 'DOUBLE', 'win_prob': 'DOUBLE',
      'surface_elo_before': 'DOUBLE', 'surface_elo_after': 'DOUBLE', 'opponent_surface_elo_before': 'DOUBLE',
      'surface_win_prob': 'DOUBLE', 'matches_played': 'INTEGER', 'surface_matches_played': 'INTEGER'
    })
    ORDER BY tour, match_order, won DESC`);
  return written;
}

/** Calibration fit: established players, completed non-team matches. */
export const CALIBRATION = { min_matches: 20, grid: [0.5, 1.3, 0.01] as const, min_sample: 300 };

/**
 * Fits the forecast scale factor per tour, best-of and basis into
 * elo_calibration, then adds forecast_win_prob to elo_ratings. A tour and
 * best-of with too few matches to fit (WTA best of 5) uses the tour's
 * best-of-3 factor in this table; the elo tool turns a best-of-3 forecast into
 * best of 5 through the per-set chance instead.
 */
export async function calibrateElo(c: DuckDBConnection): Promise<void> {
  const [lo, hi, step] = CALIBRATION.grid;
  await c.run(`
    CREATE TABLE elo_calibration AS
    WITH m AS (
      SELECT m.tour, m.best_of,
             w.elo_before - w.opponent_elo_before AS d_overall,
             coalesce(((w.elo_before - w.opponent_elo_before) + (w.surface_elo_before - w.opponent_surface_elo_before)) / 2,
                      w.elo_before - w.opponent_elo_before) AS d_blend
      FROM matches m
      JOIN elo_ratings w ON w.match_id = m.match_id AND w.player_id = m.winner_id
      JOIN elo_ratings l ON l.match_id = m.match_id AND l.player_id = m.loser_id
      WHERE m.outcome = 'completed' AND m.category NOT IN ('team', 'other')
        AND w.matches_played >= ${CALIBRATION.min_matches} AND l.matches_played >= ${CALIBRATION.min_matches}),
    g AS (SELECT round(unnest(range(${Math.round(lo * 100)}, ${Math.round(hi * 100) + 1}, ${Math.round(step * 100)})) / 100, 2) AS k),
    b AS (
      SELECT tour, best_of, 'overall' AS basis, d_overall AS d FROM m
      UNION ALL SELECT tour, best_of, 'blend', d_blend FROM m),
    ll AS (
      SELECT tour, best_of, basis, k, count(*) AS matches, avg(ln(1 + pow(10, -k * d / 400))) AS log_loss
      FROM b, g GROUP BY ALL)
    SELECT tour, best_of, basis, arg_min(k, log_loss) AS k, any_value(matches) AS matches,
           round(min(log_loss), 4) AS log_loss, round(min(log_loss) FILTER (WHERE k = 1), 4) AS log_loss_uncalibrated
    FROM ll GROUP BY ALL HAVING any_value(matches) >= ${CALIBRATION.min_sample}
    ORDER BY tour, best_of, basis`);
  await c.run(`
    CREATE TABLE elo_ratings_f AS
    SELECT e.*, round(1 / (1 + pow(10, -coalesce(k.k, k3.k, 1) * coalesce(
             ((e.elo_before - e.opponent_elo_before) + (e.surface_elo_before - e.opponent_surface_elo_before)) / 2,
             e.elo_before - e.opponent_elo_before) / 400)), 4) AS forecast_win_prob
    FROM elo_ratings e
    JOIN matches m USING (match_id)
    LEFT JOIN elo_calibration k ON k.tour = e.tour AND k.best_of = m.best_of AND k.basis = 'blend'
    LEFT JOIN elo_calibration k3 ON k3.tour = e.tour AND k3.best_of = 3 AND k3.basis = 'blend'
    ORDER BY e.tour, e.match_order, e.won DESC`);
  await c.run('DROP TABLE elo_ratings');
  await c.run('ALTER TABLE elo_ratings_f RENAME TO elo_ratings');
}
