import type { Params, Row, TennisDb } from './db.js';

// The queries behind the MCP tools. Every id is tour-qualified
// ('atp:104925'): ATP and WTA player ids overlap (see build.ts).

export const TOURS = ['atp', 'wta'] as const;
export const SURFACES = ['Hard', 'Clay', 'Grass', 'Carpet'] as const;
export const CATEGORIES = ['grand_slam', 'masters', 'tour_finals', 'tour', 'olympics', 'team', 'other'] as const;
export const ROUNDS = ['R128', 'R64', 'R32', 'R16', 'RR', 'QF', 'SF', 'BR', 'F', 'ER'] as const;

export type Tour = typeof TOURS[number];
export type Surface = typeof SURFACES[number];
export type Category = typeof CATEGORIES[number];
export type Round = typeof ROUNDS[number];

/** A refusal the agent can act on: a name that matched nothing, or several. */
export class UserError extends Error {
  constructor(message: string, readonly candidates: Row[] = []) { super(message); }
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

// ── Players ─────────────────────────────────────────────────────────────────

const PLAYER_COLS = `player_id, name, tour, country, hand, dob, height_cm, best_rank, best_rank_date,
  tour_level_matches, tour_level_titles, matches, first_match, last_match`;

export interface PlayerSummary extends Row {
  player_id: string; name: string; tour: Tour; country: string | null; hand: string | null;
  dob: string | null; height_cm: number | null; best_rank: number | null; best_rank_date: string | null;
  tour_level_matches: number; tour_level_titles: number; matches: number;
  first_match: string | null; last_match: string | null;
}

// 'atp:104925', or 'atp:tml-m0x5' for a player only TennisMyLife has.
const ID_RE = /^(atp|wta):(\d+|tml-[a-z0-9]+)$/i;

// Search terms: lowercase words, LIKE wildcards removed. Accents are stripped
// in SQL (strip_accents) so 'Swiatek' finds 'Świątek' and the reverse.
const words = (q: string) => q.replace(/[%_\\]/g, ' ').split(/\s+/).map(w => w.trim()).filter(Boolean).slice(0, 6);

export async function searchPlayers(db: TennisDb, query: string, tour?: Tour, limit = 10): Promise<PlayerSummary[]> {
  return (await findPlayers(db, query, tour, limit)).players;
}

/** Players whose name holds every word; failing that, the closest spellings (fuzzy). */
async function findPlayers(db: TennisDb, query: string, tour: Tour | undefined, limit: number) {
  const ws = words(query);
  if (!ws.length) return { players: [] as PlayerSummary[], fuzzy: false };
  const params: Params = { q: ws.join(' '), tour, limit };
  ws.forEach((w, i) => { params[`w${i}`] = w; });
  const tourSql = tour ? 'AND tour = $tour' : '';
  const like = ws.map((_, i) => `search_name LIKE '%' || lower(strip_accents($w${i})) || '%'`).join(' AND ');
  // Players with matches first, then the exact name, then a last name that
  // is the whole query ('Nadal'), then the most tour-level matches: the
  // famous player before namesakes.
  const hits = await db.all<PlayerSummary>(`
    SELECT ${PLAYER_COLS} FROM players
    WHERE ${like} ${tourSql}
    ORDER BY matches > 0 DESC,
             search_name = lower(strip_accents($q)) DESC,
             lower(strip_accents(coalesce(last_name, ''))) = lower(strip_accents($q)) DESC,
             tour_level_matches DESC, matches DESC, last_match DESC NULLS LAST
    LIMIT $limit`, params);
  if (hits.length) return { players: hits, fuzzy: false };
  // Nothing contains every word: try a typo-tolerant match on the full name
  // and on the last name ('Djokovich', 'Sabalenk').
  const close = await db.all<PlayerSummary>(`
    SELECT ${PLAYER_COLS} FROM (
      SELECT *, greatest(jaro_winkler_similarity(search_name, lower(strip_accents($q))),
                         jaro_winkler_similarity(lower(strip_accents(coalesce(last_name, ''))), lower(strip_accents($q)))) AS sim
      FROM players WHERE matches > 0 ${tourSql}
    ) WHERE sim >= 0.9
    ORDER BY sim DESC, tour_level_matches DESC, matches DESC
    LIMIT $limit`, params);
  return { players: close, fuzzy: true };
}

export async function getPlayer(db: TennisDb, id: string): Promise<PlayerSummary | null> {
  return db.one<PlayerSummary>(`SELECT ${PLAYER_COLS} FROM players WHERE player_id = $id`, { id: id.toLowerCase() });
}

/**
 * A player id or a name -> one player. A name resolves when it is clearly one
 * player: a single exact match, or one player with far more tour-level
 * matches than the next ('Sinner' is Jannik, not Martin). Otherwise it is
 * refused with the candidates, so the agent can pick an id.
 */
export async function resolvePlayer(db: TennisDb, input: string, tour?: Tour) {
  const raw = input.trim();
  const id = raw.match(ID_RE);
  if (id || (/^\d+$/.test(raw) && tour)) {
    const pid = id ? `${id[1]!.toLowerCase()}:${id[2]!.toLowerCase()}` : `${tour}:${raw}`;
    const p = await getPlayer(db, pid);
    if (!p) throw new UserError(`No player with id ${pid}.`);
    return { player: p, alternatives: [] as PlayerSummary[], guessed: false };
  }
  if (/^\d+$/.test(raw)) {
    throw new UserError(`"${raw}" is a bare number: give the tour too (tour: "atp" or "wta"), or an id like atp:${raw}. ATP and WTA ids overlap.`);
  }
  const { players: found, fuzzy } = await findPlayers(db, raw, tour, 8);
  if (!found.length) throw new UserError(`No player matches "${raw}"${tour ? ` on the ${tour.toUpperCase()} side` : ''}. Try search_players with part of the name.`);
  // An exact name counts unless someone the name also fits dwarfs it ('Murray'
  // is Andy Murray, not a one-name player with two matches in 1975).
  const most = Math.max(...found.map(p => p.tour_level_matches));
  const exact = fuzzy ? [] : found.filter(p => norm(p.name) === norm(raw) && p.matches > 0 && (most < 10 || p.tour_level_matches * 3 >= most));
  const pool = exact.length ? exact : found;
  if (pool.length === 1) return { player: pool[0]!, alternatives: found.filter(p => p !== pool[0]).slice(0, 3), guessed: fuzzy };
  // Clearly one player: far more tour-level matches than anyone else the
  // name fits ('Venus' is Venus Williams, not Michael Venus).
  const [a, b] = [...pool].sort((x, y) => y.tour_level_matches - x.tour_level_matches) as [PlayerSummary, PlayerSummary];
  if (a.tour_level_matches >= 10 && a.tour_level_matches >= 3 * b.tour_level_matches) {
    return { player: a, alternatives: found.filter(p => p !== a).slice(0, 3), guessed: fuzzy };
  }
  if (fuzzy) throw new UserError(`No player is named "${raw}". Closest: ${found.slice(0, 6).map(playerLabel).join('; ')}. Call again with a player_id.`, found);
  throw new UserError(
    `"${raw}" matches several players: ${pool.slice(0, 6).map(playerLabel).join('; ')}. Call again with a player_id.`,
    pool.slice(0, 8),
  );
}

const norm = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

export const years = (p: PlayerSummary) =>
  p.first_match ? `${p.first_match.slice(0, 4)}–${p.last_match?.slice(0, 4) ?? ''}` : 'no matches';

export const playerLabel = (p: PlayerSummary) =>
  `${p.name} [${p.player_id}] ${p.country ?? ''} ${years(p)}${p.best_rank ? `, best rank ${p.best_rank}` : ''}`.replace(/\s+/g, ' ');

// ── Filters ─────────────────────────────────────────────────────────────────

export interface MatchFilters {
  year?: number;
  since?: string;
  until?: string;
  surface?: Surface;
  category?: Category[];
  round?: Round[];
  best_of?: 3 | 5;
  tour_level_only?: boolean;
  tournament?: string;
  opponent_rank_max?: number;
  result?: 'won' | 'lost';
  exclude_walkovers?: boolean;
}

/** WHERE clauses over `player_matches` (or `matches`, which shares the columns used). */
export function filterSql(f: MatchFilters, view: 'player' | 'neutral' = 'player') {
  const where: string[] = [];
  const params: Params = {};
  if (f.year) { where.push('year = $f_year'); params['f_year'] = f.year; }
  if (f.since) { where.push('tourney_date >= $f_since::DATE'); params['f_since'] = f.since; }
  if (f.until) { where.push('tourney_date <= $f_until::DATE'); params['f_until'] = f.until; }
  if (f.surface) { where.push('surface = $f_surface'); params['f_surface'] = f.surface; }
  if (f.category?.length) {
    where.push(`category IN (${f.category.map((_, i) => `$f_cat${i}`).join(', ')})`);
    f.category.forEach((c, i) => { params[`f_cat${i}`] = c; });
  }
  if (f.round?.length) {
    where.push(`round IN (${f.round.map((_, i) => `$f_round${i}`).join(', ')})`);
    f.round.forEach((r, i) => { params[`f_round${i}`] = r; });
  }
  if (f.best_of) { where.push('best_of = $f_bo'); params['f_bo'] = f.best_of; }
  if (f.tour_level_only) where.push('tour_level');
  if (f.tournament) {
    words(f.tournament).forEach((w, i) => {
      where.push(`(lower(strip_accents(tourney_name)) LIKE '%' || lower(strip_accents($f_tn${i})) || '%'
               OR lower(strip_accents(event_name)) LIKE '%' || lower(strip_accents($f_tn${i})) || '%')`);
      params[`f_tn${i}`] = w;
    });
  }
  if (f.exclude_walkovers) where.push(`outcome <> 'walkover'`);
  if (view === 'player') {
    if (f.opponent_rank_max) { where.push('opponent_rank <= $f_orank'); params['f_orank'] = f.opponent_rank_max; }
    if (f.result) where.push(f.result === 'won' ? 'won' : 'NOT won');
  }
  return { where, params };
}

// ── Statistics ──────────────────────────────────────────────────────────────

// Serve and return numbers from the integer totals in the match stats. Each
// rate counts only the matches that have what it needs: point rates need
// has_stats, hold and break rates need has_game_stats (service games), and
// break-point rates need break points on both sides. An empty rate is NULL,
// never 0. W-L counts every match but walkovers.
const S = (c: string, ok = 'ok') => `sum(${c}) FILTER (WHERE ${ok})`;
const pct = (a: string, b: string) => `round(100.0 * (${a}) / nullif(${b}, 0), 1)`;
export const STATS_AGG = `
  count(*) AS matches,
  count(*) FILTER (WHERE won) AS wins,
  count(*) FILTER (WHERE NOT won) AS losses,
  ${pct('count(*) FILTER (WHERE won)', 'count(*)')} AS win_pct,
  count(*) FILTER (WHERE ok) AS matches_with_stats,
  count(*) FILTER (WHERE okg) AS matches_with_game_stats,
  ${pct(`${S('sv_gms', 'okg')} - (${S('bp_faced', 'okg')} - ${S('bp_saved', 'okg')})`, S('sv_gms', 'okg'))} AS hold_pct,
  ${pct(`${S('opp_bp_faced', 'okg')} - ${S('opp_bp_saved', 'okg')}`, S('opp_sv_gms', 'okg'))} AS break_pct,
  ${pct(`${S('first_won')} + ${S('second_won')}`, S('svpt'))} AS serve_points_won_pct,
  ${pct(`${S('opp_svpt')} - ${S('opp_first_won')} - ${S('opp_second_won')}`, S('opp_svpt'))} AS return_points_won_pct,
  ${pct(S('ace'), S('svpt'))} AS ace_pct,
  ${pct(S('df'), S('svpt'))} AS double_fault_pct,
  ${pct(S('first_in'), S('svpt'))} AS first_serve_in_pct,
  ${pct(S('first_won'), S('first_in'))} AS first_serve_won_pct,
  ${pct(S('second_won'), `${S('svpt')} - ${S('first_in')}`)} AS second_serve_won_pct,
  ${pct(`${S('opp_first_in')} - ${S('opp_first_won')}`, S('opp_first_in'))} AS first_serve_return_won_pct,
  ${pct(`${S('opp_svpt')} - ${S('opp_first_in')} - ${S('opp_second_won')}`, `${S('opp_svpt')} - ${S('opp_first_in')}`)} AS second_serve_return_won_pct,
  ${pct(S('bp_saved', 'okb'), S('bp_faced', 'okb'))} AS break_points_saved_pct,
  ${pct(`${S('opp_bp_faced', 'okb')} - ${S('opp_bp_saved', 'okb')}`, S('opp_bp_faced', 'okb'))} AS break_points_converted_pct,
  ${S('bp_faced', 'okb')} AS break_points_faced,
  ${S('opp_bp_faced', 'okb')} AS break_point_chances,
  coalesce(sum(tiebreaks_won), 0) AS tiebreaks_won,
  coalesce(sum(tiebreaks_lost), 0) AS tiebreaks_lost,
  count(*) FILTER (WHERE deciding_set AND won) AS deciding_sets_won,
  count(*) FILTER (WHERE deciding_set AND NOT won) AS deciding_sets_lost`;

/** player_matches rows with the three "has what the rate needs" flags. */
export const withFlags = (where: string) => `
  SELECT *, has_stats AS ok, has_game_stats AS okg,
         has_stats AND bp_faced IS NOT NULL AND opp_bp_faced IS NOT NULL AND bp_saved IS NOT NULL AND opp_bp_saved IS NOT NULL AS okb
  FROM player_matches WHERE ${where}`;

// Tour-wide rates for a set of matches, both sides counted: the yardstick a
// player's rates are read against. (Break rate is 100 minus hold rate.)
const TOUR_AGG = `
  count(*) AS matches,
  ${pct(`sum(w_SvGms + l_SvGms - (w_bpFaced - w_bpSaved) - (l_bpFaced - l_bpSaved)) FILTER (WHERE has_game_stats)`,
        'sum(w_SvGms + l_SvGms) FILTER (WHERE has_game_stats)')} AS hold_pct,
  ${pct(`sum(w_1stWon + w_2ndWon + l_1stWon + l_2ndWon) FILTER (WHERE has_stats)`, 'sum(w_svpt + l_svpt) FILTER (WHERE has_stats)')} AS serve_points_won_pct,
  ${pct('sum(w_ace + l_ace) FILTER (WHERE has_stats)', 'sum(w_svpt + l_svpt) FILTER (WHERE has_stats)')} AS ace_pct,
  ${pct('sum(w_1stIn + l_1stIn) FILTER (WHERE has_stats)', 'sum(w_svpt + l_svpt) FILTER (WHERE has_stats)')} AS first_serve_in_pct`;

function tourRates(r: Row | null) {
  const hold = num(r?.['hold_pct']);
  const spw = num(r?.['serve_points_won_pct']);
  return {
    matches: num(r?.['matches']) ?? 0,
    hold_pct: hold,
    break_pct: hold === null ? null : round1(100 - hold),
    serve_points_won_pct: spw,
    return_points_won_pct: spw === null ? null : round1(100 - spw),
    ace_pct: num(r?.['ace_pct']),
    first_serve_in_pct: num(r?.['first_serve_in_pct']),
  };
}

const round1 = (x: number) => Math.round(x * 10) / 10;
const diff = (a: unknown, b: unknown) => (a === null || a === undefined || b === null || b === undefined ? null : round1(Number(a) - Number(b)));

// ── Matches ─────────────────────────────────────────────────────────────────

const PLAYER_MATCH_COLS = `pm.match_id, pm.tournament_id, pm.event_id, pm.tourney_date AS date, pm.year AS season, pm.tourney_name AS tournament,
  pm.category, pm.surface, pm.round, pm.best_of, pm.outcome, pm.won, pm.player_score AS score, pm.minutes,
  pm.player_rank, pm.player_seed, pm.player_entry,
  pm.opponent_id, pm.opponent_name, pm.opponent_rank, pm.opponent_seed, pm.opponent_entry, pm.opponent_ioc AS opponent_country,
  round(e.elo_before) AS elo_before, round(e.opponent_elo_before) AS opponent_elo_before, round(e.forecast_win_prob, 3) AS elo_win_prob,
  pm.has_stats`;

const MATCH_STAT_COLS = `, pm.ace, pm.df, pm.svpt, pm.first_in, pm.first_won, pm.second_won, pm.sv_gms, pm.bp_saved, pm.bp_faced,
  pm.opp_ace, pm.opp_df, pm.opp_svpt, pm.opp_first_in, pm.opp_first_won, pm.opp_second_won, pm.opp_sv_gms, pm.opp_bp_saved, pm.opp_bp_faced`;

export async function playerMatches(db: TennisDb, pid: string, opts: {
  opponent?: string; filters: MatchFilters; limit: number; offset: number; oldest_first?: boolean; include_stats?: boolean;
}) {
  const { where, params } = filterSql(opts.filters, 'player');
  where.unshift('player_id = $pid');
  params['pid'] = pid;
  if (opts.opponent) { where.push('opponent_id = $oid'); params['oid'] = opts.opponent; }
  const order = opts.oldest_first ? 'pm.tourney_date, pm.round_order, pm.match_id' : 'pm.tourney_date DESC, pm.round_order DESC, pm.match_id DESC';
  const rows = await db.all(`
    SELECT ${PLAYER_MATCH_COLS}${opts.include_stats ? MATCH_STAT_COLS : ''}, count(*) OVER () AS total,
           count(*) FILTER (WHERE pm.outcome <> 'walkover' AND pm.won) OVER () AS total_wins,
           count(*) FILTER (WHERE pm.outcome <> 'walkover' AND NOT pm.won) OVER () AS total_losses,
           count(*) FILTER (WHERE pm.outcome = 'walkover') OVER () AS total_walkovers,
           count(*) FILTER (WHERE pm.has_stats) OVER () AS total_with_stats,
           count(*) FILTER (WHERE pm.outcome <> 'walkover' AND pm.deciding_set AND pm.won) OVER () AS total_deciding_won,
           count(*) FILTER (WHERE pm.outcome <> 'walkover' AND pm.deciding_set AND NOT pm.won) OVER () AS total_deciding_lost,
           min(pm.tourney_date) OVER () AS first_date, max(pm.tourney_date) OVER () AS last_date
    FROM (SELECT * FROM player_matches WHERE ${where.join(' AND ')}) pm
    LEFT JOIN elo_ratings e ON e.match_id = pm.match_id AND e.player_id = pm.player_id
    ORDER BY ${order} LIMIT $limit OFFSET $offset`, { ...params, limit: opts.limit, offset: opts.offset });
  const t = rows[0] ?? {};
  const strip = (r: Row) => {
    const { total: _a, total_wins: _b, total_losses: _c, total_walkovers: _d, total_with_stats: _e, first_date: _f, last_date: _g,
      total_deciding_won: _h, total_deciding_lost: _i, ...rest } = r;
    return rest;
  };
  return {
    total: num(t['total']) ?? 0,
    wins: num(t['total_wins']) ?? 0,
    losses: num(t['total_losses']) ?? 0,
    walkovers: num(t['total_walkovers']) ?? 0,
    with_stats: num(t['total_with_stats']) ?? 0,
    // Matches that went to a final set (third of three, fifth of five),
    // walkovers left out: count them from here, never from a paged list.
    deciding_sets: { won: num(t['total_deciding_won']) ?? 0, lost: num(t['total_deciding_lost']) ?? 0 },
    first_date: (t['first_date'] as string | undefined) ?? null,
    last_date: (t['last_date'] as string | undefined) ?? null,
    matches: rows.map(strip),
  };
}

// ── Head to head ────────────────────────────────────────────────────────────

export async function headToHead(db: TennisDb, a: string, b: string, filters: MatchFilters) {
  const { where, params } = filterSql(filters, 'player');
  where.unshift('player_id = $a', 'opponent_id = $b');
  Object.assign(params, { a, b });
  const matches = await db.all(`
    SELECT ${PLAYER_MATCH_COLS}, pm.level_name, pm.sets_won, pm.sets_lost, pm.deciding_set
    FROM (SELECT * FROM player_matches WHERE ${where.join(' AND ')}) pm
    LEFT JOIN elo_ratings e ON e.match_id = pm.match_id AND e.player_id = pm.player_id
    ORDER BY pm.tourney_date DESC, pm.round_order DESC`, params);
  const played = matches.filter(m => m['outcome'] !== 'walkover');
  const tally = (key: string) => {
    const out = new Map<string, { a_wins: number; b_wins: number }>();
    for (const m of played) {
      const k = String(m[key] ?? 'Unknown');
      const t = out.get(k) ?? { a_wins: 0, b_wins: 0 };
      if (m['won']) t.a_wins++; else t.b_wins++;
      out.set(k, t);
    }
    return [...out].map(([k, t]) => ({ [key]: k, ...t })).sort((x, y) => (y.a_wins + y.b_wins) - (x.a_wins + x.b_wins));
  };
  const count = (pred: (m: Row) => boolean) => ({
    a_wins: played.filter(m => pred(m) && m['won']).length,
    b_wins: played.filter(m => pred(m) && !m['won']).length,
  });
  return {
    a_wins: played.filter(m => m['won']).length,
    b_wins: played.filter(m => !m['won']).length,
    walkovers: matches.length - played.length,
    retirements: played.filter(m => m['outcome'] === 'retirement' || m['outcome'] === 'default').length,
    by_surface: tally('surface'),
    by_category: tally('category'),
    finals: count(m => m['round'] === 'F'),
    best_of_5: count(m => m['best_of'] === 5),
    deciding_sets: count(m => m['deciding_set'] === true),
    current_run: currentRun(played),
    matches,
  };
}

/** The latest winner's unbroken run of meetings (walkovers skipped), oldest
 *  first, each with its season and round, so an answer quotes the run rather
 *  than rebuilding it from the list. */
function currentRun(played: Row[]) {
  const run: Row[] = [];
  for (const m of played) {
    if (run.length && Boolean(m['won']) !== Boolean(run[0]!['won'])) break;
    run.push(m);
  }
  if (!run.length) return null;
  return {
    winner: run[0]!['won'] ? 'a' as const : 'b' as const,
    wins: run.length,
    matches: run.reverse().map(m => ({
      date: m['date'], season: m['season'], tournament: m['tournament'], round: m['round'], surface: m['surface'], score: m['score'],
    })),
  };
}

// ── Surface splits ──────────────────────────────────────────────────────────

/**
 * Per-surface results, hold and break, serve and return, each read against
 * the player's own all-surface numbers in the same window and against the
 * tour's numbers on that surface over the same dates and levels.
 */
export async function surfaceSplits(db: TennisDb, p: PlayerSummary, filters: MatchFilters) {
  const { where, params } = filterSql({ ...filters, exclude_walkovers: true }, 'player');
  where.unshift('player_id = $pid');
  params['pid'] = p.player_id;
  const base = withFlags(where.join(' AND '));
  const [baseline, bySurface] = await Promise.all([
    db.one(`SELECT ${STATS_AGG}, min(tourney_date) AS first_date, max(tourney_date) AS last_date FROM (${base})`, params),
    db.all(`SELECT surface, ${STATS_AGG}, min(tourney_date) AS first_date, max(tourney_date) AS last_date
            FROM (${base}) WHERE surface IS NOT NULL GROUP BY surface ORDER BY count(*) DESC`, params),
  ]);
  // Tour yardstick per surface: same tour, same surface, the dates the player
  // played on it, the same levels (tour-level, or the categories asked for).
  const tourWhere = ['tour = $tour', "outcome <> 'walkover'"];
  const tourParams: Params = { tour: p.tour };
  if (filters.tour_level_only) tourWhere.push('tour_level');
  if (filters.category?.length) {
    tourWhere.push(`category IN (${filters.category.map((_, i) => `$c${i}`).join(', ')})`);
    filters.category.forEach((c, i) => { tourParams[`c${i}`] = c; });
  }
  if (filters.best_of) { tourWhere.push('best_of = $bo'); tourParams['bo'] = filters.best_of; }
  const tour = await Promise.all(bySurface.map(s => db.one(`
    SELECT ${TOUR_AGG} FROM matches
    WHERE ${tourWhere.join(' AND ')} AND surface = $surface AND tourney_date BETWEEN $d0::DATE AND $d1::DATE`,
    { ...tourParams, surface: s['surface'] as string, d0: s['first_date'] as string, d1: s['last_date'] as string })));
  const tourAll = baseline?.['first_date'] ? await db.one(`
    SELECT ${TOUR_AGG} FROM matches WHERE ${tourWhere.join(' AND ')} AND tourney_date BETWEEN $d0::DATE AND $d1::DATE`,
    { ...tourParams, d0: baseline['first_date'] as string, d1: baseline['last_date'] as string }) : null;

  const KEYS = ['win_pct', 'hold_pct', 'break_pct', 'serve_points_won_pct', 'return_points_won_pct', 'ace_pct'] as const;
  const surfaces = bySurface.map((s, i) => {
    const t = tourRates(tour[i] ?? null);
    const vsBaseline = Object.fromEntries(KEYS.map(k => [k, diff(s[k], baseline?.[k])]));
    const vsTour = Object.fromEntries(KEYS.filter(k => k !== 'win_pct').map(k => [k, diff(s[k], (t as Row)[k])]));
    return { ...s, vs_own_baseline: vsBaseline, tour_average: t, vs_tour_average: vsTour } as Row;
  });
  const elo = await db.one(`
    SELECT round(arg_max(elo_after, match_order)) AS overall,
           ${SURFACES.map(s => `round(arg_max(surface_elo_after, match_order) FILTER (WHERE surface = '${s}')) AS ${s.toLowerCase()}`).join(', ')},
           max(date) AS as_of
    FROM elo_ratings WHERE player_id = $pid ${filters.until ? 'AND date <= $until::DATE' : ''}`,
    { pid: p.player_id, until: filters.until });
  return {
    baseline: baseline ? { ...baseline, tour_average: tourRates(tourAll), vs_tour_average: Object.fromEntries(
      KEYS.filter(k => k !== 'win_pct').map(k => [k, diff(baseline[k], (tourRates(tourAll) as Row)[k])])) } : null,
    surfaces,
    elo_by_surface: elo,
  };
}

// ── Rankings ────────────────────────────────────────────────────────────────

export async function rankingsOn(db: TennisDb, tour: Tour, opts: { date?: string; top: number; country?: string }) {
  const d = await db.one<{ d: string | null }>(
    `SELECT max(ranking_date) AS d FROM rankings WHERE tour = $tour ${opts.date ? 'AND ranking_date <= $date::DATE' : ''}`,
    { tour, date: opts.date });
  if (!d?.d) throw new UserError(`No ${tour.toUpperCase()} rankings${opts.date ? ` on or before ${opts.date}` : ''}. ${tour === 'atp' ? 'ATP rankings in the source start in August 1973' : 'WTA rankings in the source start in 1984'}.`);
  const rows = await db.all(`
    SELECT r."rank", r.player_id, p.name, p.country, r.points,
           CASE WHEN p.dob IS NOT NULL THEN round(date_diff('day', p.dob, r.ranking_date) / 365.25, 1) END AS age
    FROM rankings r LEFT JOIN players p USING (player_id)
    WHERE r.tour = $tour AND r.ranking_date = $d::DATE ${opts.country ? 'AND p.country = $country' : ''}
    ORDER BY r."rank" LIMIT $top`, { tour, d: d.d, top: opts.top, country: opts.country?.toUpperCase() });
  return { ranking_date: d.d, rankings: rows };
}

export async function rankingHistory(db: TennisDb, p: PlayerSummary, opts: {
  resolution: 'year_end' | 'monthly' | 'weekly'; since?: string; until?: string; max_rows: number;
}) {
  const summary = await db.one(`
    WITH r AS (SELECT * FROM rankings WHERE player_id = $pid)
    SELECT
      min("rank") AS best_rank,
      min(ranking_date) FILTER (WHERE "rank" = (SELECT min("rank") FROM r)) AS best_rank_first_date,
      arg_max("rank", ranking_date) AS latest_rank,
      arg_max(points, ranking_date) AS latest_points,
      min(ranking_date) AS first_ranking_date,
      max(ranking_date) AS latest_ranking_date,
      (SELECT max(ranking_date) FROM rankings WHERE tour = $tour) AS tour_latest_ranking_date,
      max(points) AS best_points,
      count(*) FILTER (WHERE "rank" = 1) AS lists_at_no1,
      count(*) FILTER (WHERE "rank" <= 10) AS lists_in_top10,
      min(ranking_date) FILTER (WHERE "rank" = 1) AS first_no1_date,
      min(ranking_date) FILTER (WHERE "rank" <= 10) AS first_top10_date,
      min(ranking_date) FILTER (WHERE "rank" <= 100) AS first_top100_date,
      count(*) AS ranking_lists
    FROM r`, { pid: p.player_id, tour: p.tour });
  // Years in the player's span where the tour itself has few ranking lists:
  // gaps in the source, not weeks the player was unranked.
  const thin = await db.all<{ year: number; lists: number }>(`
    SELECT year(ranking_date) AS year, count(DISTINCT ranking_date) AS lists FROM rankings
    WHERE tour = $tour AND ranking_date BETWEEN $d0::DATE AND $d1::DATE
    GROUP BY 1 HAVING count(DISTINCT ranking_date) < 40 ORDER BY 1`,
    { tour: p.tour, d0: (summary?.['first_ranking_date'] as string) ?? '1900-01-01', d1: (summary?.['latest_ranking_date'] as string) ?? '1900-01-01' });
  const range = `${opts.since ? 'AND ranking_date >= $since::DATE' : ''} ${opts.until ? 'AND ranking_date <= $until::DATE' : ''}`;
  const bucket = opts.resolution === 'year_end' ? 'year(ranking_date)::VARCHAR'
    : opts.resolution === 'monthly' ? "strftime(ranking_date, '%Y-%m')" : 'ranking_date::VARCHAR';
  const history = opts.max_rows > 0 ? await db.all(`
    SELECT ${bucket} AS period, max(ranking_date) AS ranking_date,
           arg_max("rank", ranking_date) AS "rank", arg_max(points, ranking_date) AS points
    FROM rankings WHERE player_id = $pid ${range}
    GROUP BY 1 ORDER BY 2 DESC LIMIT $max_rows`,
    { pid: p.player_id, since: opts.since, until: opts.until, max_rows: opts.max_rows }) : [];
  return { summary: summary ?? {}, history, thin_years: thin };
}

// ── Elo ─────────────────────────────────────────────────────────────────────

/** Win chance in a best-of-3 match -> the same players in a best-of-5 match. */
export function bestOf5(p3: number): number {
  // Solve p3 = s^2 (3 - 2s) for the per-set chance s, then
  // p5 = s^3 (10 - 15s + 6s^2).
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) {
    const s = (lo + hi) / 2;
    if (s * s * (3 - 2 * s) < p3) lo = s; else hi = s;
  }
  const s = (lo + hi) / 2;
  return s ** 3 * (10 - 15 * s + 6 * s * s);
}

export const eloWinProb = (ra: number, rb: number, k = 1) => 1 / (1 + 10 ** ((k * (rb - ra)) / 400));

export type Calibration = Record<string, number>; // 'atp:3:blend' -> k

/** The fitted forecast factors (elo_calibration), keyed tour:best_of:basis. */
export async function eloCalibration(db: TennisDb): Promise<Calibration> {
  const rows = await db.all<{ tour: string; best_of: number; basis: string; k: number }>(
    'SELECT tour, best_of, basis, k FROM elo_calibration');
  return Object.fromEntries(rows.map(r => [`${r.tour}:${r.best_of}:${r.basis}`, Number(r.k)]));
}

/**
 * Best-of-3 and best-of-5 chances for a rating gap, calibrated: each from its
 * own fitted factor where the tour has one; otherwise best of 5 comes from
 * the best-of-3 chance through the per-set chance (bestOf5).
 */
export function forecast(cal: Calibration, tour: string, basis: 'blend' | 'overall', ra: number, rb: number) {
  const k3 = cal[`${tour}:3:${basis}`] ?? 1;
  const k5 = cal[`${tour}:5:${basis}`];
  const bo3 = eloWinProb(ra, rb, k3);
  return { bo3, bo5: k5 === undefined ? bestOf5(bo3) : eloWinProb(ra, rb, k5), k3, k5: k5 ?? null };
}

export interface EloSnapshot { overall: number | null; surfaces: Record<string, number | null>; date: string | null; matches_played: number | null }

/** Ratings after the player's last match on or before `date` (or the latest). */
export async function eloAt(db: TennisDb, pid: string, date?: string): Promise<EloSnapshot> {
  const r = await db.one(`
    SELECT round(arg_max(elo_after, match_order), 1) AS overall, max(date) AS date, max(matches_played) AS matches_played,
           ${SURFACES.map(s => `round(arg_max(surface_elo_after, match_order) FILTER (WHERE surface = '${s}'), 1) AS ${s.toLowerCase()}`).join(', ')}
    FROM elo_ratings WHERE player_id = $pid ${date ? 'AND date <= $date::DATE' : ''}`, { pid, date });
  return {
    overall: num(r?.['overall']),
    surfaces: Object.fromEntries(SURFACES.map(s => [s, num(r?.[s.toLowerCase()])])),
    date: (r?.['date'] as string) ?? null,
    matches_played: num(r?.['matches_played']),
  };
}

/**
 * Peak ratings and the best 52-week stretch: the 52 weeks with the highest
 * average rating after each match, with at least `minMatches` matches in
 * them (surface stretches need fewer). Overall and per surface.
 */
export async function eloPeaks(db: TennisDb, pid: string, minMatches = 20, minSurfaceMatches = 8) {
  const peaks = await db.all(`
    SELECT 'Overall' AS scope, round(max(elo_after), 1) AS peak, arg_max(date, elo_after) AS peak_date, count(*) AS matches
    FROM elo_ratings WHERE player_id = $pid
    UNION ALL
    SELECT surface, round(max(surface_elo_after), 1), arg_max(date, surface_elo_after), count(*)
    FROM elo_ratings WHERE player_id = $pid AND surface IS NOT NULL GROUP BY surface`, { pid });
  const stretches = await db.all(`
    WITH o AS (
      SELECT 'Overall' AS scope, date, match_order, elo_after AS r, won FROM elo_ratings WHERE player_id = $pid
      UNION ALL
      SELECT surface, date, match_order, surface_elo_after, won FROM elo_ratings WHERE player_id = $pid AND surface IS NOT NULL
    ),
    w AS (
      SELECT scope, date AS window_end,
             avg(r) OVER win AS mean, count(*) OVER win AS n,
             count(*) FILTER (WHERE won) OVER win AS wins,
             min(date) OVER win AS window_start
      FROM o
      WINDOW win AS (PARTITION BY scope ORDER BY date RANGE BETWEEN INTERVAL 364 DAYS PRECEDING AND CURRENT ROW)
    )
    SELECT scope, round(max(mean), 1) AS mean_rating, arg_max(window_start, mean) AS window_start,
           arg_max(window_end, mean) AS window_end, arg_max(n, mean) AS matches, arg_max(wins, mean) AS wins
    FROM w WHERE n >= CASE WHEN scope = 'Overall' THEN $min ELSE $smin END
    GROUP BY scope`, { pid, min: minMatches, smin: minSurfaceMatches });
  const order = (s: unknown) => ['Overall', ...SURFACES].indexOf(String(s) as never);
  return {
    peaks: peaks.sort((a, b) => order(a['scope']) - order(b['scope'])),
    best_52_weeks: stretches.sort((a, b) => order(a['scope']) - order(b['scope'])).map((s): Row => ({
      ...s, losses: (num(s['matches']) ?? 0) - (num(s['wins']) ?? 0),
    })),
  };
}

export async function eloYearEnd(db: TennisDb, pid: string) {
  return db.all(`
    SELECT year(date) AS year, round(arg_max(elo_after, match_order)) AS elo, count(*) AS matches,
           count(*) FILTER (WHERE won) AS wins
    FROM elo_ratings WHERE player_id = $pid GROUP BY 1 ORDER BY 1 DESC`, { pid });
}

/** The Elo list on a date: players active in the 52 weeks before it. */
export async function eloTop(db: TennisDb, tour: Tour, opts: { date?: string; surface?: Surface; top: number }) {
  const end = await db.one<{ d: string }>(`SELECT max(date) AS d FROM elo_ratings WHERE tour = $tour ${opts.date ? 'AND date <= $date::DATE' : ''}`,
    { tour, date: opts.date });
  if (!end?.d) throw new UserError(`No ${tour.toUpperCase()} Elo ratings on or before ${opts.date}.`);
  const col = opts.surface ? 'surface_elo_after' : 'elo_after';
  const rows = await db.all(`
    WITH last AS (
      SELECT player_id, arg_max(${col}, match_order) AS rating, max(date) AS last_match, count(*) AS matches
      FROM elo_ratings
      WHERE tour = $tour AND date <= $d::DATE ${opts.surface ? 'AND surface = $surface' : ''}
      GROUP BY player_id
    )
    SELECT row_number() OVER (ORDER BY rating DESC) AS "rank", l.player_id, p.name, p.country, round(l.rating, 1) AS rating,
           l.last_match, l.matches
    FROM last l JOIN players p USING (player_id)
    WHERE l.last_match > $d::DATE - INTERVAL 365 DAYS
    ORDER BY rating DESC LIMIT $top`, { tour, d: end.d, surface: opts.surface, top: opts.top });
  return { as_of: end.d, ratings: rows };
}

// ── Tournaments ─────────────────────────────────────────────────────────────

const TOURNAMENT_COLS = `tournament_id, tour, tourney_id, event_id, event_name, tourney_name, tourney_date, year, surface,
  draw_size, level, level_name, category, tour_level, best_of, main_draw_matches,
  champion_id, champion_name, runner_up_id, runner_up_name, final_score`;

const CATEGORY_RANK = `CASE category WHEN 'grand_slam' THEN 0 WHEN 'masters' THEN 1 WHEN 'tour_finals' THEN 2
  WHEN 'olympics' THEN 3 WHEN 'tour' THEN 4 WHEN 'team' THEN 5 ELSE 6 END`;

/**
 * A tournament edition from an edition id ('atp:2019-540'), an event id
 * ('atp:wimbledon') or a name, with an optional year (default: the latest
 * edition). Refuses with the candidates when a name fits both tours.
 */
export async function resolveEdition(db: TennisDb, input: string, opts: { year?: number; tour?: Tour }) {
  const raw = input.trim();
  const params: Params = { year: opts.year, tour: opts.tour };
  const yearSql = opts.year ? 'AND year = $year' : '';
  const tourSql = opts.tour ? 'AND tour = $tour' : '';
  let found: Row[];
  const id = raw.match(/^(atp|wta):(.+)$/i);
  if (id) {
    const key = `${id[1]!.toLowerCase()}:${id[2]!.toLowerCase()}`;
    found = await db.all(`SELECT ${TOURNAMENT_COLS} FROM tournaments WHERE lower(tournament_id) = $key`, { key });
    if (!found.length) {
      found = await db.all(`SELECT ${TOURNAMENT_COLS} FROM tournaments WHERE event_id = $key ${yearSql} ORDER BY tourney_date DESC`, { ...params, key });
    }
    if (!found.length) throw new UserError(`No tournament or event with id ${raw}${opts.year ? ` in ${opts.year}` : ''}.`);
  } else {
    const ws = words(raw);
    if (!ws.length) throw new UserError('Give a tournament name or id.');
    ws.forEach((w, i) => { params[`w${i}`] = w; });
    const match = (col: string) => ws.map((_, i) => `lower(strip_accents(${col})) LIKE '%' || lower(strip_accents($w${i})) || '%'`).join(' AND ');
    // Events whose current name or any edition's name fits.
    const events = await db.all(`
      SELECT event_id, any_value(tour) AS tour, arg_max(event_name, tourney_date) AS event_name,
             min(${CATEGORY_RANK}) AS cat_rank, max(tourney_date) AS last_date, count(*) AS editions,
             bool_or(${match('event_name')}) AS name_hit
      FROM tournaments
      WHERE ((${match('event_name')}) OR (${match('tourney_name')})) ${tourSql}
      GROUP BY event_id
      HAVING bool_or(true ${yearSql})
      ORDER BY name_hit DESC, cat_rank, last_date DESC, editions DESC
      LIMIT 10`, params);
    if (!events.length) {
      throw new UserError(`No tournament matches "${raw}"${opts.year ? ` in ${opts.year}` : ''}${opts.tour ? ` (${opts.tour.toUpperCase()})` : ''}.`);
    }
    const top = events[0]!;
    if (!opts.tour) {
      // The same event on both tours (Wimbledon): ask which.
      const other = events.find(e => e['tour'] !== top['tour'] && e['cat_rank'] === top['cat_rank'] && e['name_hit'] === top['name_hit']
        && norm(String(e['event_name'])) === norm(String(top['event_name'])));
      if (other) {
        throw new UserError(
          `"${raw}" is an event on both tours: ${top['event_id']} and ${other['event_id']}. Call again with tour "atp" or "wta", or one of those ids.`,
          [top, other],
        );
      }
    }
    found = await db.all(`SELECT ${TOURNAMENT_COLS} FROM tournaments WHERE event_id = $eid ${yearSql} ORDER BY tourney_date DESC`,
      { ...params, eid: top['event_id'] as string });
    if (!found.length) throw new UserError(`${top['event_name']} [${top['event_id']}] has no edition in ${opts.year}.`);
  }
  return { edition: found[0]!, same_season: found.slice(1) };
}

export async function tournamentDraw(db: TennisDb, t: Row, pastEditions: number) {
  const matches = await db.all(`
    SELECT match_id, round, round_order, match_num, winner_id, winner_name, winner_seed, winner_entry, winner_rank, winner_ioc AS winner_country,
           loser_id, loser_name, loser_seed, loser_entry, loser_rank, loser_ioc AS loser_country, score, outcome, best_of, minutes
    FROM matches WHERE tournament_id = $tid
    ORDER BY round_order DESC, match_num`, { tid: t['tournament_id'] as string });
  const rounds: { round: string; matches: Row[] }[] = [];
  for (const m of matches) {
    const { round_order: _r, match_num: _n, ...rest } = m;
    const last = rounds[rounds.length - 1];
    if (last && last.round === m['round']) last.matches.push(rest); else rounds.push({ round: String(m['round']), matches: [rest] });
  }
  const event = await db.one(`
    SELECT event_id, arg_max(event_name, tourney_date) AS event_name, count(*) AS editions, min(year) AS first_year, max(year) AS last_year,
           list(DISTINCT tourney_name ORDER BY tourney_name) AS names
    FROM tournaments WHERE event_id = $eid GROUP BY event_id`, { eid: t['event_id'] as string });
  const past = pastEditions > 0 ? await db.all(`
    SELECT tournament_id, year, tourney_name, surface, champion_id, champion_name, runner_up_id, runner_up_name, final_score
    FROM tournaments WHERE event_id = $eid AND tourney_date < $d::DATE
    ORDER BY tourney_date DESC LIMIT $n`, { eid: t['event_id'] as string, d: t['tourney_date'] as string, n: pastEditions }) : [];
  return { event, rounds, matches: matches.length, past_editions: past };
}

// ── Player profile ──────────────────────────────────────────────────────────

export async function playerProfile(db: TennisDb, p: PlayerSummary) {
  const pid = p.player_id;
  const wl = `count(*) FILTER (WHERE won) AS wins, count(*) FILTER (WHERE NOT won) AS losses`;
  const tl = `player_id = $pid AND tour_level AND outcome <> 'walkover'`;
  const [career, bySurface, byCategory, byYear, titles, ranking, elo, peaks] = await Promise.all([
    db.one(`SELECT ${wl}, ${pct('count(*) FILTER (WHERE won)', 'count(*)')} AS win_pct FROM player_matches WHERE ${tl}`, { pid }),
    db.all(`SELECT coalesce(surface, 'Unknown') AS surface, ${wl}, ${pct('count(*) FILTER (WHERE won)', 'count(*)')} AS win_pct
            FROM player_matches WHERE ${tl} GROUP BY 1 ORDER BY count(*) DESC`, { pid }),
    db.all(`SELECT category, ${wl} FROM player_matches WHERE ${tl} GROUP BY 1 ORDER BY count(*) DESC`, { pid }),
    db.all(`
      WITH m AS (SELECT year, ${wl} FROM player_matches WHERE ${tl} GROUP BY year),
      t AS (SELECT year, count(*) AS titles FROM tournaments
            WHERE champion_id = $pid AND tour_level AND category <> 'team' GROUP BY year),
      r AS (SELECT year(ranking_date) AS year, arg_max("rank", ranking_date) AS year_end_rank
            FROM rankings WHERE player_id = $pid GROUP BY 1),
      e AS (SELECT year(date) AS year, round(arg_max(elo_after, match_order)) AS year_end_elo
            FROM elo_ratings WHERE player_id = $pid GROUP BY 1)
      SELECT year, coalesce(m.wins, 0) AS wins, coalesce(m.losses, 0) AS losses,
             coalesce(t.titles, 0) AS titles, r.year_end_rank, e.year_end_elo
      FROM m FULL JOIN t USING (year) FULL JOIN r USING (year) FULL JOIN e USING (year)
      WHERE coalesce(m.wins, 0) + coalesce(m.losses, 0) + coalesce(t.titles, 0) > 0 OR r.year_end_rank IS NOT NULL
      ORDER BY year DESC`, { pid }),
    db.all(`
      SELECT tournament_id, event_id, year, tourney_name, category, surface, runner_up_name, final_score
      FROM tournaments WHERE champion_id = $pid AND tour_level AND category <> 'team'
      ORDER BY tourney_date DESC`, { pid }),
    rankingHistory(db, p, { resolution: 'year_end', max_rows: 0 }),
    eloAt(db, pid),
    eloPeaks(db, pid),
  ]);
  const titlesByCategory: Record<string, number> = {};
  for (const t of titles) titlesByCategory[String(t['category'])] = (titlesByCategory[String(t['category'])] ?? 0) + 1;
  return {
    career_tour_level: career ?? { wins: 0, losses: 0, win_pct: null },
    by_surface: bySurface,
    by_category: byCategory,
    by_year: byYear,
    titles_total: titles.length,
    titles_by_category: titlesByCategory,
    titles,
    ranking: ranking.summary,
    ranking_thin_years: ranking.thin_years,
    elo: { latest: elo, peaks: peaks.peaks, best_52_weeks: peaks.best_52_weeks },
  };
}

// ── Dataset and coverage ────────────────────────────────────────────────────

export const TABLES = ['players', 'tournaments', 'matches', 'player_matches', 'rankings', 'elo_ratings', 'elo_calibration', 'charted_matches', 'coverage', 'dataset_info'] as const;

export async function datasetMeta(db: TennisDb): Promise<Record<string, string>> {
  return Object.fromEntries((await db.all<{ key: string; value: string }>(
    'SELECT key, value FROM dataset_info ORDER BY key')).map(r => [r.key, r.value]));
}

export async function schema(db: TennisDb) {
  const cols = await db.all<{ table_name: string; column_name: string; data_type: string }>(`
    SELECT table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema = 'main' ORDER BY table_name, ordinal_position`);
  return TABLES.map(t => ({
    name: t,
    columns: cols.filter(c => c.table_name === t).map(c => ({ name: c.column_name, type: c.data_type })),
  })).filter(t => t.columns.length); // a database built before a table existed does without it
}

/**
 * Filled share per column from the coverage table, grouped by decade (or by
 * year), for one table and optionally a tour, column, category and years.
 */
export async function coverage(db: TennisDb, opts: {
  table: string; tour?: Tour; column?: string; category?: string; from_year?: number; to_year?: number; by: 'decade' | 'year';
}) {
  const period = opts.by === 'year' ? 'year' : '(year // 10) * 10';
  return db.all(`
    SELECT tour, ${opts.table === 'players' ? 'NULL' : period} AS period, column_name,
           sum("rows") AS "rows", sum(filled) AS filled, round(sum(filled) / nullif(sum("rows"), 0), 3) AS filled_share
    FROM coverage
    WHERE table_name = $table ${opts.tour ? 'AND tour = $tour' : ''} ${opts.column ? 'AND column_name = $column' : ''}
      ${opts.category ? 'AND category = $category' : ''}
      ${opts.from_year ? 'AND year >= $from' : ''} ${opts.to_year ? 'AND year <= $to' : ''}
    GROUP BY ALL ORDER BY tour, column_name, period`,
    { table: opts.table, tour: opts.tour, column: opts.column, category: opts.category, from: opts.from_year, to: opts.to_year });
}

/** Share of matches with point stats / game stats for one tour over a span of seasons. */
export async function statsShare(db: TennisDb, tour: string, y0: number, y1: number, tourLevelOnly = true) {
  return db.one<{ rows: number; with_stats: number; with_game_stats: number }>(`
    SELECT count(*) AS "rows", count(*) FILTER (WHERE has_stats) AS with_stats, count(*) FILTER (WHERE has_game_stats) AS with_game_stats
    FROM matches WHERE tour = $tour AND year BETWEEN $y0 AND $y1 ${tourLevelOnly ? 'AND tour_level' : ''}`, { tour, y0, y1 });
}
