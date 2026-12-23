import { statSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CODES, COLUMN_NOTES } from './codes.js';
import { NoDataError, QueryError, type Row, TennisDb, sqlMemoryMb } from './db.js';
import { ATTRIBUTION, ELO_NOTE, FULL_CREDIT_URL, Notes, footer } from './notes.js';
import { dbPath } from './paths.js';
import {
  CATEGORIES, type MatchFilters, type PlayerSummary, ROUNDS, SURFACES, TOURS, UserError,
  coverage, datasetMeta, eloAt, eloCalibration, eloPeaks, eloTop, eloYearEnd, forecast, headToHead, playerLabel,
  playerMatches, playerProfile, rankingHistory, rankingsOn, resolveEdition, resolvePlayer, schema, searchPlayers,
  surfaceSplits, tournamentDraw, years,
} from './tennis.js';

export const VERSION = '0.1.2';

// ── The database, opened once and reopened after a sync ───────────────────

let current: { db: TennisDb; mtime: number } | null = null;
let opening: Promise<TennisDb> | null = null;

export async function database(): Promise<TennisDb> {
  const path = dbPath();
  let mtime = 0;
  try { mtime = statSync(path).mtimeMs; } catch { /* missing: open() says how to sync */ }
  if (current && current.mtime === mtime) return current.db;
  if (opening) return opening;
  opening = (async () => {
    try {
      const db = await TennisDb.open(path);
      const old = current;
      current = { db, mtime };
      old?.db.close();
      return db;
    } finally {
      opening = null;
    }
  })();
  return opening;
}

// ── Result helpers ──────────────────────────────────────────────────────────

type Result = { content: { type: 'text'; text: string }[]; structuredContent?: Row; isError?: boolean };

// Every result carries its coverage notes and the credit line, in the text
// and in structuredContent.
const ok = (text: string, data: Row, notes: Notes): Result => {
  const list = notes.get();
  return {
    content: [{ type: 'text', text: text + footer(list) }],
    structuredContent: { ...data, coverage_notes: list, attribution: ATTRIBUTION },
  };
};

// `isError` is required, not cosmetic: a tool with an outputSchema must return
// structuredContent unless it reports an error.
const fail = (text: string): Result => ({ content: [{ type: 'text', text }], isError: true });

async function run(fn: (db: TennisDb) => Promise<Result>): Promise<Result> {
  try {
    return await fn(await database());
  } catch (e) {
    if (e instanceof NoDataError || e instanceof UserError || e instanceof QueryError) return fail(e.message);
    return fail(`Error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const pct = (v: unknown) => (v === null || v === undefined ? '–' : `${v}%`);
const n = (v: unknown) => (v === null || v === undefined ? '–' : String(v));
const signed = (v: unknown) => (v === null || v === undefined ? '–' : `${Number(v) > 0 ? '+' : ''}${v}`);
const rank = (r: unknown) => (r ? ` (#${r})` : '');
const wl = (r: Row | null | undefined) => `${n(r?.['wins'] ?? 0)}–${n(r?.['losses'] ?? 0)}`;
const asNum = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const yearOf = (d: unknown) => (d ? Number(String(d).slice(0, 4)) : null);

function playerMatchLine(m: Row): string {
  const wo = m['outcome'] === 'walkover';
  const res = `${m['won'] ? 'W' : 'L'}${wo ? ' (walkover)' : ''}`;
  const score = wo ? '' : ` ${m['score'] ?? ''}`;
  const prob = m['elo_win_prob'] !== null && m['elo_win_prob'] !== undefined ? `, Elo chance ${Math.round(Number(m['elo_win_prob']) * 100)}%` : '';
  const season = m['season'] != null && Number(m['season']) !== yearOf(m['date']) ? ` (${m['season']} season)` : '';
  return `${m['date']}${season} ${m['tournament']} ${m['round']} (${m['surface'] ?? '?'}): ${res}${score} vs ${m['opponent_name']}${rank(m['opponent_rank'])} [${m['opponent_id']}]${prob}`;
}

const ROUND_WORDS: Record<string, string> = {
  F: 'final', SF: 'semifinal', QF: 'quarterfinal', R16: 'round of 16', R32: 'round of 32', R64: 'round of 64',
  R128: 'round of 128', RR: 'round robin', BR: 'bronze-medal match', ER: 'early round',
};
const roundWords = (r: unknown) => ROUND_WORDS[String(r)] ?? String(r);

const seedOf = (seed: unknown, entry: unknown) => (seed ? ` [${seed}]` : entry ? ` (${entry})` : '');

function drawLine(m: Row): string {
  const wo = m['outcome'] === 'walkover' ? ' (walkover)' : '';
  return `${m['winner_name']}${seedOf(m['winner_seed'], m['winner_entry'])} d. ${m['loser_name']}${seedOf(m['loser_seed'], m['loser_entry'])} ${m['score'] ?? ''}${wo}`.trim();
}

const resolvedNote = (input: string, r: { player: PlayerSummary; alternatives: PlayerSummary[]; guessed?: boolean }) =>
  r.guessed ? `No player is named "${input}"; read as the closest spelling, ${r.player.name} [${r.player.player_id}]. Check that this is the player meant.`
    : /^(atp|wta):\d+$/i.test(input.trim()) || !r.alternatives.length ? false
      : `"${input}" was read as ${r.player.name} [${r.player.player_id}]; it also matched ${r.alternatives.map(a => `${a.name} [${a.player_id}]`).join(', ')}.`;

const handText = (h: string | null) => (h === 'L' ? 'left-handed' : h === 'R' ? 'right-handed' : h === 'A' ? 'ambidextrous' : 'hand unknown');

// ── Shared input fields ─────────────────────────────────────────────────────

const tourIn = z.enum(TOURS).optional().describe('atp (men) or wta (women). Needed only when a name or bare number could be either.');
const playerIn = (what = 'The player') =>
  z.string().min(1).describe(`${what}: a name ("Sinner", "Iga Swiatek") or a player_id ("atp:206173"). A name that fits several players is refused with the candidates.`);
const dateIn = z.string().regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, 'YYYY, YYYY-MM or YYYY-MM-DD');
const filterIn = {
  year: z.number().int().min(1968).max(2100).optional().describe('One season.'),
  since: dateIn.optional().describe('From this date (YYYY-MM-DD, or YYYY / YYYY-MM for the start of it).'),
  until: dateIn.optional().describe('Up to this date (YYYY-MM-DD, or YYYY / YYYY-MM for the end of it).'),
  surface: z.enum(SURFACES).optional(),
  category: z.array(z.enum(CATEGORIES)).optional().describe('Event categories, e.g. ["grand_slam"] or ["masters","grand_slam"].'),
  best_of: z.union([z.literal(3), z.literal(5)]).optional().describe('Only best-of-3 or only best-of-5 matches.'),
  tour_level_only: z.boolean().optional().describe('Only tour-level main draws (version 1 holds little else).'),
};

// '2024' -> '2024-01-01' / '2024-12-31'; '2024-03' -> first / last day.
function dateBound(d: string | undefined, end: boolean): string | undefined {
  if (!d) return undefined;
  if (/^\d{4}$/.test(d)) return end ? `${d}-12-31` : `${d}-01-01`;
  if (/^\d{4}-\d{2}$/.test(d)) {
    if (!end) return `${d}-01`;
    const [y, m] = d.split('-').map(Number) as [number, number];
    return `${d}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  }
  return d;
}

type FilterArgs = {
  year?: number; since?: string; until?: string; surface?: MatchFilters['surface']; category?: MatchFilters['category'];
  best_of?: 3 | 5; tour_level_only?: boolean;
};

const filters = (a: FilterArgs, extra: Partial<MatchFilters> = {}): MatchFilters => ({
  year: a.year, since: dateBound(a.since, false), until: dateBound(a.until, true), surface: a.surface,
  category: a.category, best_of: a.best_of, tour_level_only: a.tour_level_only, ...extra,
});

function describeFilters(f: MatchFilters): string {
  const parts = [
    f.year && `${f.year}`, f.since && `from ${f.since}`, f.until && `to ${f.until}`, f.surface,
    f.category?.length && f.category.join('/'), f.round?.length && `rounds ${f.round.join('/')}`,
    f.best_of && `best of ${f.best_of}`, f.tour_level_only && 'tour-level', f.tournament && `"${f.tournament}"`,
    f.opponent_rank_max && `vs top ${f.opponent_rank_max}`, f.result,
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

// ── Output schemas ──────────────────────────────────────────────────────────
// Loose on purpose: they name the top-level keys an agent can rely on. Every
// result also has coverage_notes and attribution.

const any = z.unknown();
const out = (shape: Record<string, z.ZodType>) =>
  z.object({ ...shape, coverage_notes: z.array(z.string()), attribution: z.string() }).loose();

// ── Server ──────────────────────────────────────────────────────────────────

const instructions = (sql: boolean) => `Open Tennis Data: ATP and WTA tour-level singles since 1968 (Grand Slams, Masters / WTA 1000, other tour events, the finals, Olympics, Davis / BJK Cup), with serve and return statistics, weekly rankings, Elo ratings and a coverage table. Source: Tennis Abstract. Credit it when you use the data (credit and license: ${FULL_CREDIT_URL}).

- The data stops at a fixed date (data_coverage says which). Say "as of <that date>" for rankings, form and records; never present it as live.
- Player ids carry their tour ('atp:104925', 'wta:216347'): ATP and WTA ids overlap. Tools take a name or an id; a name that fits several players is refused with the candidates.
- Match dates are tournament start dates, not the day a match was played. Some events belong to a season other than their start date's year (most often a late-December start opening the next season): name an event by its season (each match's season field; the United Cup dated 2024-12-27 is the 2025 edition).
- Win-loss records leave out walkovers, as the tours do; a final won by walkover still counts as a title.
- Serve and return statistics: ATP from 1991, WTA from 2003 (partial until 2016; WTA service-game counts, which hold and break rates need, mostly start in 2015). A missing statistic is missing, never zero. Each result's coverage_notes say what its numbers rest on: pass them on.
- ATP and WTA Elo ratings are separate scales, and the tours never meet: no rating, dominance measure, win chance or verdict compares a man with a woman.
- When the data cannot answer a question, say so and why, then offer what it can compute. Do not fill the gap with general knowledge or a guess.
- Take records and counts from a tool's totals${sql ? ' or a SQL count' : ''}, not by counting listed matches (lists are paged; player_matches totals the W-L and deciding sets of the whole filtered set), and check that the parts you quote add up to the totals you quote.
${sql
  ? '- run_sql takes read-only DuckDB SQL for anything the other tools do not cover; data_coverage with include_schema lists the tables, columns and codes.'
  : '- This server has no run_sql. A question that needs a query across many players or matches (league tables, the biggest upsets, specialists ranked across a tour) cannot be answered here: say so, give what the other tools show for the players named, and mention that a locally run Open Tennis Data server adds run_sql.'}`;

/** The most a run_sql answer holds. */
const SQL_MAX_BYTES = 1_000_000;

export interface ServerOptions {
  /** Offer run_sql (default true). */
  sql?: boolean;
  /** run_sql limits. */
  sqlMaxRows?: number;
  sqlTimeoutMs?: number;
  /** Memory for run_sql's own process, in MB (default OPENTENNISDATA_SQL_MEMORY, or 2 GB). */
  sqlMemoryMb?: number;
  /** Most run_sql queries running or waiting at once; more are refused as busy (default no cap). */
  sqlMaxPending?: number;
  /** A per-caller run_sql limit (the HTTP server's): take() is 0 to go ahead, else ms to wait. */
  sqlLimit?: { perMinute: number; take: () => number };
}

export function createServer(opts: ServerOptions = {}): McpServer {
  const sql = opts.sql !== false;
  const server = new McpServer(
    { name: 'opentennisdata', version: VERSION, title: 'Open Tennis Data' },
    { instructions: instructions(sql) },
  );
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  // ── 1. search_players ──
  server.registerTool('search_players', {
    title: 'Search players',
    description: 'Find ATP and WTA players by name, accents and small typos forgiven. Returns player_ids (tour-qualified, like "atp:104925") with country, years active, best rank, tour-level matches and titles. Use it when a name is ambiguous or another tool refused one.',
    inputSchema: {
      query: z.string().min(1).describe('A name or part of one: "Federer", "Serena", "de Minaur".'),
      tour: tourIn,
      limit: z.number().int().min(1).max(50).default(10),
    },
    outputSchema: out({ query: z.string(), players: z.array(z.record(z.string(), any)) }),
    annotations: { title: 'Search players', ...readOnly },
  }, async ({ query, tour, limit }) => run(async db => {
    const players = await searchPlayers(db, query, tour, limit);
    const text = players.length
      ? `${players.length} player${players.length === 1 ? '' : 's'} for "${query}":\n${players.map(p =>
        `- ${playerLabel(p)}; ${p.tour_level_matches} tour-level matches, ${p.tour_level_titles} titles`).join('\n')}`
      : `No player matches "${query}".`;
    return ok(text, { query, players }, new Notes());
  }));

  // ── 2. player_profile ──
  server.registerTool('player_profile', {
    title: 'Player profile',
    description: 'One player\'s career: bio, tour-level W-L overall, by surface, by category and by year (with titles, year-end rank and year-end Elo), every title, ranking peaks (best rank, ranking lists at No. 1), and Elo (latest, peak and best 52-week stretch, overall and per surface).',
    inputSchema: { player: playerIn(), tour: tourIn },
    outputSchema: out({ player: z.record(z.string(), any), career_tour_level: any, titles_total: z.number(), titles: z.array(any), ranking: any, elo: any, by_year: z.array(any) }),
    annotations: { title: 'Player profile', ...readOnly },
  }, async ({ player, tour }) => run(async db => {
    const R = await resolvePlayer(db, player, tour);
    const p = R.player;
    const [prof, meta] = await Promise.all([playerProfile(db, p), datasetMeta(db)]);
    const notes = new Notes().add(resolvedNote(player, R));
    const end = meta[`${p.tour}_last_match`];
    const active = !!(p.last_match && end && Date.parse(end) - Date.parse(p.last_match) < 366 * 864e5);
    if (active) notes.dataEnd(meta, p.tour);
    notes.rankingGaps(p.tour, prof.ranking_thin_years).listCounts((prof.ranking as Row)['lists_at_no1']).add(ELO_NOTE);
    const career = prof.career_tour_level as Row;
    const r = prof.ranking as Row;
    const peak = prof.elo.peaks.find(x => x['scope'] === 'Overall');
    const best = prof.elo.best_52_weeks.find(x => x['scope'] === 'Overall');
    const lines = [
      `${p.name} [${p.player_id}], ${p.tour.toUpperCase()}${p.country ? `, ${p.country}` : ''}`,
      `Born ${p.dob ?? 'unknown'}; ${handText(p.hand)}; ${p.height_cm ? `${p.height_cm} cm` : 'height unknown'}. Matches ${years(p)}.`,
      `Tour-level W-L: ${wl(career)} (${pct(career['win_pct'])}). Titles: ${prof.titles_total}${
        Object.keys(prof.titles_by_category).length ? ` (${Object.entries(prof.titles_by_category).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}.`,
      `Ranking: best ${n(r['best_rank'])}${r['best_rank_first_date'] ? ` (first ${r['best_rank_first_date']})` : ''}; No. 1 in ${n(r['lists_at_no1'])} ranking lists, top 10 in ${n(r['lists_in_top10'])}; latest ${n(r['latest_rank'])} (${n(r['latest_ranking_date'])}).`,
      `Elo: latest ${n(prof.elo.latest.overall)} (after ${n(prof.elo.latest.date)}); peak ${n(peak?.['peak'])} (${n(peak?.['peak_date'])})${best ? `; best 52 weeks ${best['mean_rating']} avg (${best['window_start']} to ${best['window_end']}, ${best['wins']}–${best['losses']})` : ''}.`,
      `By surface (tour-level): ${prof.by_surface.map(s => `${s['surface']} ${wl(s)} (${pct(s['win_pct'])})`).join('; ') || '–'}.`,
      '',
      'Year: W-L, titles, year-end rank, year-end Elo',
      ...prof.by_year.slice(0, 30).map(y => `${y['year']}: ${wl(y)}, ${y['titles']} title${y['titles'] === 1 ? '' : 's'}, rank ${n(y['year_end_rank'])}, Elo ${n(y['year_end_elo'])}`),
      ...(prof.by_year.length > 30 ? [`(${prof.by_year.length - 30} earlier years in structuredContent)`] : []),
    ];
    if (prof.titles.length) {
      lines.push('', `Titles, latest first${prof.titles.length > 25 ? ` (25 of ${prof.titles.length}; all in structuredContent)` : ''}:`,
        ...prof.titles.slice(0, 25).map(t => `${t['year']} ${t['tourney_name']} (${t['category']}, ${t['surface'] ?? '?'}) d. ${t['runner_up_name']} ${t['final_score'] ?? ''}`.trim()));
    }
    return ok(lines.join('\n'), { player: p, ...prof }, notes);
  }));

  // ── 3. head_to_head ──
  server.registerTool('head_to_head', {
    title: 'Head to head',
    description: 'Every meeting between two players of the same tour, with the tally (walkovers not counted), splits by surface and category, finals, best-of-5 and deciding sets, the current run of wins (oldest first, each meeting named by season and round), and each match with its season and player A\'s pre-match Elo win chance. Filters narrow the meetings (surface, category, dates).',
    inputSchema: {
      player_a: playerIn('Player A'),
      player_b: playerIn('Player B'),
      tour: tourIn,
      ...filterIn,
      limit: z.number().int().min(0).max(200).default(30).describe('Most recent meetings to list in the text (all are in structuredContent).'),
    },
    outputSchema: out({ player_a: any, player_b: any, a_wins: z.number(), b_wins: z.number(), by_surface: z.array(any), matches: z.array(any) }),
    annotations: { title: 'Head to head', ...readOnly },
  }, async ({ player_a, player_b, tour, limit, ...f }) => run(async db => {
    // Each name is resolved on its own (on both tours unless tour is given),
    // so a name from the other tour is reported, not misread as a namesake.
    const A = await resolvePlayer(db, player_a, tour);
    const B = await resolvePlayer(db, player_b, tour);
    const a = A.player, b = B.player;
    if (a.tour !== b.tour) throw new UserError(`${a.name} is ${a.tour.toUpperCase()} and ${b.name} is ${b.tour.toUpperCase()}: they never met in this data.`);
    if (a.player_id === b.player_id) throw new UserError('Give two different players.');
    const flt = filters(f);
    const h = await headToHead(db, a.player_id, b.player_id, flt);
    const played = h.a_wins + h.b_wins;
    const notes = new Notes().add(resolvedNote(player_a, A)).add(resolvedNote(player_b, B))
      .walkovers(h.walkovers).seasons(h.matches)
      .add(played > 0 && played < 5 && `Only ${played} meeting${played === 1 ? '' : 's'}: a head-to-head this short says little on its own.`)
      .add(h.retirements > 0 && `${h.retirements} of the meetings ended in a retirement or default; they count as wins, as the tours count them.`);
    const lead = h.a_wins === h.b_wins ? `${a.name} and ${b.name} are level ${h.a_wins}–${h.b_wins}`
      : h.a_wins > h.b_wins ? `${a.name} leads ${b.name} ${h.a_wins}–${h.b_wins}` : `${b.name} leads ${a.name} ${h.b_wins}–${h.a_wins}`;
    const split = (rows: Row[], key: string) => rows.map(r => `${r[key]} ${r['a_wins']}–${r['b_wins']}`).join('; ');
    const lines = played || h.walkovers ? [
      `${lead}${describeFilters(flt)}. (Tallies below are ${a.name}–${b.name}.)`,
      `By surface: ${split(h.by_surface, 'surface') || '–'}.`,
      `By category: ${split(h.by_category, 'category') || '–'}.`,
      `Finals ${h.finals.a_wins}–${h.finals.b_wins}; best of 5 ${h.best_of_5.a_wins}–${h.best_of_5.b_wins}; deciding sets ${h.deciding_sets.a_wins}–${h.deciding_sets.b_wins}.`,
      ...(h.current_run && h.current_run.wins > 1 ? [`Current run: ${h.current_run.winner === 'a' ? a.name : b.name} has won the last ${h.current_run.wins} meetings, oldest first: ${
        h.current_run.matches.map(m => `${m.tournament} ${m.season} ${roundWords(m.round)} (${m.surface ?? '?'})`).join(', ')}.`] : []),
      '',
      `Meetings, latest first, from ${a.name}'s side:`,
      ...h.matches.slice(0, limit).map(playerMatchLine),
      ...(h.matches.length > limit ? [`(${h.matches.length - limit} more in structuredContent)`] : []),
    ] : [`${a.name} and ${b.name} never met${describeFilters(flt)} in tour-level main draws.`];
    return ok(lines.join('\n'), { player_a: a, player_b: b, filters: flt, ...h }, notes);
  }));

  // ── 4. player_matches ──
  server.registerTool('player_matches', {
    title: 'Player matches',
    description: 'A player\'s matches, latest first (or oldest first), with filters: opponent, season or dates, surface, category, round, best-of, result, opponent ranking, tournament name. Each match has its season (which can differ from the start date\'s year: a late-December start usually opens the next season), the score from the player\'s side, both ranks and the pre-match Elo win chance; include_stats adds the serve and return counts. Gives totals (W-L, deciding sets W-L, walkovers) for the whole filtered set and pages with limit/offset.',
    inputSchema: {
      player: playerIn(),
      tour: tourIn,
      opponent: z.string().optional().describe('Only matches against this player (name or id).'),
      ...filterIn,
      round: z.array(z.enum(ROUNDS)).optional().describe('Rounds, e.g. ["F"] for finals, ["SF","F"].'),
      tournament: z.string().optional().describe('Tournament or event name contains this ("Wimbledon", "Indian Wells").'),
      result: z.enum(['won', 'lost']).optional(),
      opponent_rank_max: z.number().int().min(1).optional().describe('Only opponents ranked this or better at the time, e.g. 10 for top-10 opponents.'),
      include_stats: z.boolean().default(false).describe('Add per-match serve/return counts (aces, serve points, service games, break points) for both sides.'),
      oldest_first: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0),
    },
    outputSchema: out({ player: any, total: z.number(), wins: z.number(), losses: z.number(), matches: z.array(any) }),
    annotations: { title: 'Player matches', ...readOnly },
  }, async ({ player, tour, opponent, round, tournament, result, opponent_rank_max, include_stats, oldest_first, limit, offset, ...f }) => run(async db => {
    const R = await resolvePlayer(db, player, tour);
    const p = R.player;
    const O = opponent ? await resolvePlayer(db, opponent, tour) : undefined;
    const opp = O?.player;
    if (opp && opp.tour !== p.tour) throw new UserError(`${p.name} is ${p.tour.toUpperCase()} and ${opp.name} is ${opp.tour.toUpperCase()}: they never met in this data.`);
    const flt = filters(f, { round, tournament, result, opponent_rank_max });
    const res = await playerMatches(db, p.player_id, { opponent: opp?.player_id, filters: flt, limit, offset, oldest_first, include_stats });
    const notes = new Notes().add(resolvedNote(player, R)).add(O && opponent && resolvedNote(opponent, O)).walkovers(res.walkovers).seasons(res.matches);
    if (include_stats) notes.stats({ matches: res.total - res.walkovers, withStats: res.with_stats, tour: p.tour, firstYear: yearOf(res.first_date) });
    if (!flt.until && !flt.year) notes.dataEnd(await datasetMeta(db), p.tour);
    const head = `${p.name} [${p.player_id}]${opp ? ` vs ${opp.name}` : ''}${describeFilters(flt)}: ${res.total} matches, ${res.wins}–${res.losses}${res.walkovers ? ` (+${res.walkovers} walkover${res.walkovers === 1 ? '' : 's'})` : ''}${
      res.total ? `; deciding sets ${res.deciding_sets.won}–${res.deciding_sets.lost}` : ''}`;
    const text = res.total
      ? `${head}. Showing ${offset + 1}–${offset + res.matches.length}${res.total > offset + res.matches.length ? ` (next: offset ${offset + res.matches.length})` : ''}.\n${res.matches.map(playerMatchLine).join('\n')}`
      : `${head}.`;
    return ok(text, { player: p, opponent: opp ?? null, filters: flt, offset, ...res }, notes);
  }));

  // ── 5. surface_splits ──
  server.registerTool('surface_splits', {
    title: 'Surface splits',
    description: 'How a player does on each surface, read two ways: against the player\'s own all-surface numbers in the same window, and against the tour average on that surface over the same dates and levels. Per surface: W-L and win %, hold %, break %, serve and return points won, ace %; plus surface Elo. Use period "last_52_weeks" for current form, or since/until/year for any window.',
    inputSchema: {
      player: playerIn(),
      tour: tourIn,
      period: z.enum(['career', 'last_52_weeks']).default('career').describe('career, or the 52 weeks up to as_of.'),
      as_of: dateIn.optional().describe('End of the last_52_weeks window (default: the end of the data).'),
      ...filterIn,
      tour_level_only: z.boolean().default(true),
    },
    outputSchema: out({ player: any, window: any, baseline: any, surfaces: z.array(any), elo_by_surface: any }),
    annotations: { title: 'Surface splits', ...readOnly },
  }, async ({ player, tour, period, as_of, ...f }) => run(async db => {
    const R = await resolvePlayer(db, player, tour);
    const p = R.player;
    const meta = await datasetMeta(db);
    const flt = filters(f);
    if (period === 'last_52_weeks') {
      const end = dateBound(as_of, true) ?? meta[`${p.tour}_last_match`] ?? new Date().toISOString().slice(0, 10);
      flt.since = new Date(Date.parse(end) - 364 * 864e5).toISOString().slice(0, 10);
      flt.until = end;
    }
    const s = await surfaceSplits(db, p, flt);
    const base = s.baseline as Row | null;
    const notes = new Notes().add(resolvedNote(player, R));
    if (!base || !Number(base['matches'])) {
      const msg = `${p.name} has no ${flt.tour_level_only ? 'tour-level ' : ''}matches${describeFilters(flt)}${period === 'last_52_weeks' ? ` (last match: ${p.last_match ?? 'none'}; pass as_of to look at an earlier window)` : ''}.`;
      return ok(msg, { player: p, window: { since: flt.since ?? null, until: flt.until ?? null }, baseline: null, surfaces: [], elo_by_surface: s.elo_by_surface }, notes);
    }
    notes.stats({ matches: Number(base['matches']), withStats: Number(base['matches_with_stats']), withGameStats: Number(base['matches_with_game_stats']), tour: p.tour, firstYear: yearOf(base['first_date']) });
    for (const x of s.surfaces) notes.sample(Number(x['matches']), `matches on ${x['surface']}`);
    if (period === 'last_52_weeks' && !as_of) notes.dataEnd(meta, p.tour);
    notes.add('Tour averages: every match on that surface, same tour, same dates and levels, both players counted. Differences are in percentage points.').add(ELO_NOTE);
    const row = (x: Row) => {
      const t = x['tour_average'] as Row; const d = x['vs_tour_average'] as Row; const o = x['vs_own_baseline'] as Row | undefined;
      return [
        `${x['surface'] ?? 'All surfaces'}: ${wl(x)} (${pct(x['win_pct'])}${o ? `, ${signed(o['win_pct'])} vs own` : ''})`,
        `  hold ${pct(x['hold_pct'])} (tour ${pct(t['hold_pct'])}, ${signed(d['hold_pct'])}${o ? `; vs own ${signed(o['hold_pct'])}` : ''})`,
        `  break ${pct(x['break_pct'])} (tour ${pct(t['break_pct'])}, ${signed(d['break_pct'])}${o ? `; vs own ${signed(o['break_pct'])}` : ''})`,
        `  serve pts won ${pct(x['serve_points_won_pct'])} (tour ${pct(t['serve_points_won_pct'])}, ${signed(d['serve_points_won_pct'])}); return pts won ${pct(x['return_points_won_pct'])} (tour ${pct(t['return_points_won_pct'])}, ${signed(d['return_points_won_pct'])}); aces ${pct(x['ace_pct'])} (tour ${pct(t['ace_pct'])})`,
        `  ${x['matches_with_stats']} of ${x['matches']} matches with statistics`,
      ].join('\n');
    };
    const e = s.elo_by_surface as Row | null;
    const text = [
      `${p.name} [${p.player_id}] by surface${describeFilters({ ...flt, since: undefined, until: undefined, year: undefined })}, matches ${base['first_date']} to ${base['last_date']}${period === 'last_52_weeks' ? ` (last 52 weeks to ${flt.until})` : ''}:`,
      row({ ...base, surface: 'All surfaces' }),
      ...s.surfaces.map(row),
      `Elo (after ${n(e?.['as_of'])}): overall ${n(e?.['overall'])}; ${SURFACES.map(x => `${x} ${n(e?.[x.toLowerCase()])}`).join(', ')}.`,
    ].join('\n');
    return ok(text, { player: p, window: { since: flt.since ?? null, until: flt.until ?? null, first_match: base['first_date'], last_match: base['last_date'] }, ...s }, notes);
  }));

  // ── 6. ranking_history ──
  server.registerTool('ranking_history', {
    title: 'Ranking history',
    description: 'Official ATP / WTA rankings (ATP from 1973, WTA from 1984). With a player: best rank, the number of ranking lists at No. 1 and in the top 10, and the ranking over time (year-end, monthly or weekly). Without one: the top N of a tour on a date (the latest list on or before it). The source misses some weekly lists (early ATP years, frozen and skipped weeks), so list counts run below official weeks-at-No.-1 totals; gaps stay gaps.',
    inputSchema: {
      player: playerIn().optional(),
      tour: tourIn,
      date: dateIn.optional().describe('For the top-N list: the list on or before this date (default: the latest).'),
      top: z.number().int().min(1).max(500).default(20).describe('Size of the top-N list.'),
      country: z.string().length(3).optional().describe('Top-N list: only players of this IOC country code, e.g. "ESP".'),
      resolution: z.enum(['year_end', 'monthly', 'weekly']).default('year_end'),
      since: dateIn.optional(),
      until: dateIn.optional(),
      max_rows: z.number().int().min(0).max(2000).default(60),
    },
    outputSchema: out({ player: any, summary: any, history: z.array(any), ranking_date: any, rankings: z.array(any) }),
    annotations: { title: 'Ranking history', ...readOnly },
  }, async ({ player, tour, date, top, country, resolution, since, until, max_rows }) => run(async db => {
    const meta = await datasetMeta(db);
    if (!player) {
      if (!tour) throw new UserError('Give a player, or a tour ("atp" or "wta") for the top-N list.');
      const r = await rankingsOn(db, tour, { date: dateBound(date, true), top, country });
      const notes = new Notes();
      if (!date) notes.dataEnd(meta, tour);
      if (tour === 'atp' && r.ranking_date < '1980-01-01') notes.add('ATP ranking lists are sparse in the source before 1980 (2 to 39 a year): the list shown may be weeks older than the date asked for.');
      if (r.ranking_date < (date ?? '')) notes.add(`The latest list on or before ${date} is from ${r.ranking_date}.`);
      const text = `${tour.toUpperCase()} rankings of ${r.ranking_date}${country ? `, ${country.toUpperCase()} only` : ''}:\n${r.rankings.map(x =>
        `${x['rank']}. ${x['name']} [${x['player_id']}] ${x['country'] ?? ''} ${n(x['points'])} pts${x['age'] ? `, age ${x['age']}` : ''}`).join('\n')}`;
      return ok(text, { player: null, summary: null, history: [], ...r }, notes);
    }
    const R = await resolvePlayer(db, player, tour);
    const p = R.player;
    const h = await rankingHistory(db, p, { resolution, since: dateBound(since, false), until: dateBound(until, true), max_rows });
    const s = h.summary as Row;
    const notes = new Notes().add(resolvedNote(player, R)).rankingGaps(p.tour, h.thin_years).listCounts(s['lists_at_no1']);
    if (s['latest_ranking_date'] && s['latest_ranking_date'] === s['tour_latest_ranking_date']) notes.dataEnd(meta, p.tour);
    const text = Number(s['ranking_lists'] ?? 0) === 0
      ? `${p.name} [${p.player_id}] never appears in the ${p.tour.toUpperCase()} rankings in this data.`
      : [
        `${p.name} [${p.player_id}]: best rank ${n(s['best_rank'])} (first ${n(s['best_rank_first_date'])}); No. 1 in ${n(s['lists_at_no1'])} ranking lists${s['first_no1_date'] ? ` (first ${s['first_no1_date']})` : ''}; top 10 in ${n(s['lists_in_top10'])}; latest ${n(s['latest_rank'])} on ${n(s['latest_ranking_date'])}${s['latest_ranking_date'] !== s['tour_latest_ranking_date'] ? ' (not in the latest list)' : ''}.`,
        `${n(s['ranking_lists'])} ranking lists in the source include ${p.name}.`,
        ...(h.history.length ? ['', `${resolution.replace('_', '-')} ranks, latest first:`, ...h.history.map(x => `${x['period']}: ${x['rank']}${x['points'] !== null && x['points'] !== undefined ? ` (${x['points']} pts)` : ''}`)] : []),
      ].join('\n');
    return ok(text, { player: p, summary: s, history: h.history, thin_years: h.thin_years, ranking_date: null, rankings: [] }, notes);
  }));

  // ── 7. tournament_draw ──
  server.registerTool('tournament_draw', {
    title: 'Tournament draw',
    description: 'One edition of a tournament: champion, final, and every main-draw match round by round (seeds and entry codes), plus past champions of the event. Takes a name ("Wimbledon", "Indian Wells"), an event id ("atp:wimbledon") or an edition id ("atp:2019-540"); without a year, the latest edition. Events are linked across years and renames (Key Biscayne is Miami).',
    inputSchema: {
      tournament: z.string().min(1).describe('Name, event id or edition id.'),
      year: z.number().int().min(1968).max(2100).optional(),
      tour: tourIn,
      past_editions: z.number().int().min(0).max(80).default(10).describe('Past champions to list.'),
    },
    outputSchema: out({ edition: any, event: any, rounds: z.array(any), past_editions: z.array(any) }),
    annotations: { title: 'Tournament draw', ...readOnly },
  }, async ({ tournament, year, tour, past_editions }) => run(async db => {
    const { edition: t, same_season } = await resolveEdition(db, tournament, { year, tour });
    const d = await tournamentDraw(db, t, past_editions);
    const drawSize = Number(t['draw_size']);
    const notes = new Notes()
      .add(same_season.length > 0 && `${t['event_name']} had ${same_season.length + 1} editions that season; this is ${t['tournament_id']} (${t['tourney_date']}). Others: ${same_season.map(x => `${x['tournament_id']} (${x['tourney_date']})`).join(', ')}.`)
      .add(drawSize > 1 && t['category'] !== 'team' && t['category'] !== 'tour_finals' && d.matches < drawSize - 1 - drawSize / 4
        && `The source has ${d.matches} main-draw matches for a draw of ${drawSize}: some rounds are missing or the draw had many byes.`);
    const ev = d.event as Row | null;
    const lines = [
      `${t['tourney_name']} ${t['year']} [${t['tournament_id']}], ${String(t['tour']).toUpperCase()} ${t['level_name']}, ${t['surface'] ?? 'surface unknown'}, draw ${n(t['draw_size'])}, best of ${n(t['best_of'])}, starting ${t['tourney_date']}.`,
      t['champion_name'] ? `Champion: ${t['champion_name']} d. ${t['runner_up_name']} ${t['final_score'] ?? ''}`.trim() : 'No final in the data.',
      ...(ev ? [`Event: ${ev['event_name']} [${ev['event_id']}], ${ev['editions']} editions ${ev['first_year']}–${ev['last_year']}.`] : []),
      '',
      ...d.rounds.flatMap(r => [`${r.round}:`, ...r.matches.map(m => `  ${drawLine(m)}`)]),
    ];
    if (d.past_editions.length) {
      lines.push('', 'Earlier champions:', ...d.past_editions.map(x => `${x['year']} ${x['champion_name'] ?? '–'} d. ${x['runner_up_name'] ?? '–'} ${x['final_score'] ?? ''}`.trim()));
    }
    return ok(lines.join('\n'), { edition: t, other_editions_that_season: same_season, ...d }, notes);
  }));

  // ── 8. elo ──
  server.registerTool('elo', {
    title: 'Elo ratings',
    description: 'Elo ratings, overall and per surface. With a player: the rating on a date (default latest), peaks, the best 52-week stretch, and year-end ratings. With a player and an opponent of the same tour: both ratings (each on its own date, or each at its best 52 weeks) and the win chance on each surface for best of 3 and best of 5, an estimate from Elo alone. With no player: the tour\'s Elo top N on a date (players active in the 52 weeks before it).',
    inputSchema: {
      player: playerIn().optional(),
      tour: tourIn,
      date: dateIn.optional().describe('Rating on this date (the player\'s, or the top-N list\'s). Default: latest.'),
      opponent: z.string().optional().describe('Compare with this player (name or id), same tour.'),
      opponent_date: dateIn.optional().describe('The opponent\'s rating on this date (default: same as date).'),
      use_best_52_weeks: z.boolean().default(false).describe('Compare each player at their best 52-week stretch (overall and per surface) instead of on a date: "X at their best vs Y at their best".'),
      surface: z.enum(SURFACES).optional().describe('For the top-N list: rank by this surface\'s rating.'),
      top: z.number().int().min(1).max(200).default(20),
      min_matches: z.number().int().min(5).max(80).default(20).describe('Matches a 52-week stretch needs to count (surface stretches need 8, or this if lower).'),
    },
    outputSchema: out({ player: any, rating: any, peaks: z.array(any), best_52_weeks: z.array(any), comparison: any, ratings: z.array(any) }),
    annotations: { title: 'Elo ratings', ...readOnly },
  }, async ({ player, tour, date, opponent, opponent_date, use_best_52_weeks, surface, top, min_matches }) => run(async db => {
    const meta = await datasetMeta(db);
    const notes = new Notes().add(ELO_NOTE);
    if (!player) {
      if (!tour) throw new UserError('Give a player, or a tour ("atp" or "wta") for the Elo top-N list.');
      const r = await eloTop(db, tour, { date: dateBound(date, true), surface, top });
      if (!date) notes.dataEnd(meta, tour);
      const text = `${tour.toUpperCase()} ${surface ? `${surface} ` : ''}Elo top ${top} as of ${r.as_of} (active in the previous 52 weeks):\n${r.ratings.map(x =>
        `${x['rank']}. ${x['name']} [${x['player_id']}] ${x['rating']} (last match ${x['last_match']})`).join('\n')}`;
      return ok(text, { player: null, rating: null, peaks: [], best_52_weeks: [], comparison: null, ...r }, notes);
    }
    const R = await resolvePlayer(db, player, tour);
    const p = R.player;
    notes.add(resolvedNote(player, R));
    const smin = Math.min(8, min_matches);
    const [at, pk, ye] = await Promise.all([eloAt(db, p.player_id, dateBound(date, true)), eloPeaks(db, p.player_id, min_matches, smin), eloYearEnd(db, p.player_id)]);
    if (at.overall === null) throw new UserError(`${p.name} has no Elo rating${date ? ` on or before ${date}` : ''} (no tour-level matches).`);
    if (!date) notes.dataEnd(meta, p.tour);
    const lines = [
      `${p.name} [${p.player_id}] Elo after ${at.date} (${at.matches_played} matches): overall ${at.overall}; ${SURFACES.map(s => `${s} ${n(at.surfaces[s])}`).join(', ')}.`,
      `Peaks: ${pk.peaks.map(x => `${x['scope']} ${x['peak']} (${x['peak_date']})`).join('; ')}.`,
      `Best 52 weeks: ${pk.best_52_weeks.map(x => `${x['scope']} ${x['mean_rating']} avg (${x['window_start']} to ${x['window_end']}, ${x['wins']}–${x['losses']})`).join('; ') || `no 52-week stretch with ${min_matches}+ matches`}.`,
    ];
    // A peak can share the latest date with a lower current rating: every match
    // carries its tournament's start date, so a rating can rise and fall under one date.
    const current = (scope: unknown) => (scope === 'Overall' ? at.overall : at.surfaces[scope as (typeof SURFACES)[number]]);
    const sameDate = pk.peaks.filter(x => String(x['peak_date']) === String(at.date) && Number(x['peak']) !== Number(current(x['scope'])));
    if (sameDate.length) {
      notes.add(`The ${sameDate.map(x => x['scope']).join(' and ')} peak${sameDate.length > 1 ? 's' : ''} dated ${at.date} came earlier in that event: matches carry their tournament's start date, so a rating can rise and then fall under one date.`);
    }
    let comparison: Row | null = null;
    if (opponent) {
      const O = await resolvePlayer(db, opponent, tour);
      const o = O.player;
      notes.add(resolvedNote(opponent, O));
      if (o.tour !== p.tour) throw new UserError(`${p.name} is ${p.tour.toUpperCase()} and ${o.name} is ${o.tour.toUpperCase()}: ATP and WTA Elo are separate scales and the tours never meet, so the data holds no win chance or verdict between them. Compare each with players of their own tour instead.`);
      if (o.player_id === p.player_id) throw new UserError('Give two different players.');
      const met = await db.one(`SELECT count(*) AS n, count(*) FILTER (WHERE won) AS w FROM player_matches
        WHERE player_id = $a AND opponent_id = $b AND outcome <> 'walkover'`, { a: p.player_id, b: o.player_id });
      const meetings = { played: Number(met?.['n'] ?? 0), player_wins: Number(met?.['w'] ?? 0) };
      notes.add(meetings.played === 0
        ? `${p.name} and ${o.name} never met in a tour-level match: this estimate is the only comparison the data can make.`
        : `${p.name} and ${o.name} met ${meetings.played} time${meetings.played === 1 ? '' : 's'} at tour level (${p.name} ${meetings.player_wins}–${meetings.played - meetings.player_wins}; head_to_head has the matches). The estimate is not their record.`);
      const scopes = ['Overall', ...SURFACES] as const;
      const cal = await eloCalibration(db);
      const r3 = (scope: string): 'blend' | 'overall' => (scope === 'Overall' ? 'overall' : 'blend');
      let ra: Record<string, number | null>, rb: Record<string, number | null>, basis: string;
      const extra: Row = {};
      if (use_best_52_weeks) {
        const ob = await eloPeaks(db, o.player_id, min_matches, smin);
        const pick = (rows: Row[]) => Object.fromEntries(scopes.map(s => [s, asNum(rows.find(x => x['scope'] === s)?.['mean_rating'])]));
        ra = pick(pk.best_52_weeks); rb = pick(ob.best_52_weeks);
        basis = 'each player\'s best 52-week average, overall and per surface';
        extra['opponent_best_52_weeks'] = ob.best_52_weeks;
        lines.push(`${o.name} [${o.player_id}] best 52 weeks: ${ob.best_52_weeks.map(x => `${x['scope']} ${x['mean_rating']} avg (${x['window_start']} to ${x['window_end']}, ${x['wins']}–${x['losses']})`).join('; ') || 'none'}.`);
        notes.add('A surface rating builds slowly where a player has few matches a year (grass above all), so a best 52 weeks on a surface can fall after the player\'s real peak there; the blend with the overall rating softens this.');
      } else {
        const oa = await eloAt(db, o.player_id, dateBound(opponent_date ?? date, true));
        ra = { Overall: at.overall, ...at.surfaces }; rb = { Overall: oa.overall, ...oa.surfaces };
        basis = `${p.name} after ${at.date}, ${o.name} after ${oa.date}`;
        extra['opponent_rating_date'] = oa.date;
      }
      // On a surface the chance comes from the blend of overall and surface
      // rating (half each), as Tennis Abstract does: a surface rating alone
      // lags for players with few matches on it.
      const blend = (r: Record<string, number | null>, s: string) =>
        s === 'Overall' ? r['Overall'] ?? null
          : r[s] === null || r[s] === undefined || r['Overall'] === null || r['Overall'] === undefined ? null
            : Math.round(((r['Overall'] + r[s]) / 2) * 10) / 10;
      const rows = scopes.map(s => {
        const a = blend(ra, s), b = blend(rb, s);
        const base = { scope: s, player_rating: a, opponent_rating: b, player_surface_rating: s === 'Overall' ? null : ra[s] ?? null, opponent_surface_rating: s === 'Overall' ? null : rb[s] ?? null };
        if (a === null || b === null) return { ...base, win_prob_bo3: null, win_prob_bo5: null };
        const f = forecast(cal, p.tour, r3(s), a, b);
        return { ...base, win_prob_bo3: Math.round(f.bo3 * 1000) / 1000, win_prob_bo5: Math.round(f.bo5 * 1000) / 1000 };
      });
      const k = (bo: number, b: string) => cal[`${p.tour}:${bo}:${b}`];
      const kText = `k = ${k(3, 'blend') ?? '–'} for best of 3${k(5, 'blend') !== undefined ? `, ${k(5, 'blend')} for best of 5` : ' (best of 5 from the per-set chance)'}`;
      comparison = {
        opponent: o, basis, meetings, rows,
        method: `Overall: overall ratings. Surfaces: half overall, half surface rating. Chance = 1 / (1 + 10^(-k × gap / 400)), with k fitted on ${p.tour.toUpperCase()} matches between established players (${kText}; elo_calibration has all factors).`,
        calibration: Object.fromEntries(Object.entries(cal).filter(([key]) => key.startsWith(`${p.tour}:`))),
        ...extra,
      };
      notes.add(`Win chances are estimates from Elo alone, calibrated on past ${p.tour.toUpperCase()} matches (raw Elo is too sure of the favourite in best of 3). They cannot see equipment, court speed, conditions or the depth of each era's field.`);
      lines.push('', `${p.name} vs ${o.name} (${basis}); chance ${p.name} wins:`,
        ...rows.map(r => `${r.scope}: ${n(r.player_rating)} vs ${n(r.opponent_rating)}${r.scope !== 'Overall' ? ` (blend; surface alone ${n(r.player_surface_rating)} vs ${n(r.opponent_surface_rating)})` : ''}${r.win_prob_bo3 !== null ? ` -> best of 3 ${Math.round(r.win_prob_bo3 * 100)}%, best of 5 ${Math.round((r.win_prob_bo5 ?? 0) * 100)}%` : ' -> no rating'}`));
    }
    if (!comparison) lines.push('', 'Year-end Elo:', ...ye.slice(0, 30).map(y => `${y['year']}: ${y['elo']} (${y['wins']}–${Number(y['matches']) - Number(y['wins'])})`));
    return ok(lines.join('\n'), { player: p, rating: at, peaks: pk.peaks, best_52_weeks: pk.best_52_weeks, year_end: ye, comparison, ratings: [] }, notes);
  }));

  // ── 9. data_coverage ──
  server.registerTool('data_coverage', {
    title: 'Data coverage',
    description: `What the data holds and how complete it is: version, source, build date, the last match and ranking per tour, row counts, license, the Elo method, and the measured share of filled values per column by tour and decade (or year). include_schema adds every table and column, the codes (category, level, round, entry, outcome) and column notes${sql ? ', for writing run_sql queries' : ''}. Check it before trusting a statistic from an early era.`,
    inputSchema: {
      table: z.enum(['matches', 'players', 'rankings']).default('matches'),
      tour: tourIn,
      column: z.string().optional().describe('One column, e.g. "has_stats", "minutes", "winner_rank", "w_SvGms". Default: a summary set.'),
      category: z.enum(CATEGORIES).optional(),
      from_year: z.number().int().min(1968).max(2100).optional(),
      to_year: z.number().int().min(1968).max(2100).optional(),
      by: z.enum(['decade', 'year']).default('decade'),
      include_schema: z.boolean().default(false),
    },
    outputSchema: out({ dataset: any, coverage: z.array(any), tables: z.array(any), codes: any, column_notes: any }),
    annotations: { title: 'Data coverage', ...readOnly },
  }, async ({ table, tour, column, category, from_year, to_year, by, include_schema }) => run(async db => {
    const meta = await datasetMeta(db);
    const SUMMARY: Record<string, string[]> = {
      matches: ['has_stats', 'has_game_stats', 'minutes', 'winner_rank', 'winner_seed', 'winner_age', 'winner_ht'],
      players: ['dob', 'hand', 'height_cm', 'country', 'wikidata_id'],
      rankings: ['weekly_lists'],
    };
    const rows = await coverage(db, { table, tour, column, category, from_year, to_year, by });
    const cov = column ? rows : rows.filter(r => SUMMARY[table]!.includes(String(r['column_name'])));
    const dataset = {
      version: meta['version'], built_at: meta['built_at'], schema_version: meta['schema_version'], scope: meta['scope'],
      source: meta['source'], synced_at: meta['synced_at'], license: meta['license'], attribution: meta['attribution'],
      data_through: Object.fromEntries(TOURS.map(t => [t, {
        first_match: meta[`${t}_first_match`] ?? null, last_match: meta[`${t}_last_match`] ?? null,
        last_ranking: meta[`${t}_last_ranking`] ?? null, matches: asNum(meta[`${t}_matches`]),
      }])),
      row_counts: JSON.parse(meta['row_counts'] ?? '{}') as Record<string, number>,
      elo: JSON.parse(meta['elo'] ?? '{}') as Row,
      warnings: JSON.parse(meta['warnings'] ?? '[]') as string[],
    };
    const byCol = new Map<string, Row[]>();
    for (const r of cov) {
      const k = `${r['tour']} ${r['column_name']}`;
      byCol.set(k, [...(byCol.get(k) ?? []), r]);
    }
    const lines = [
      `Open Tennis Data ${dataset.version} (built ${dataset.built_at}; schema ${dataset.schema_version}); ${dataset.scope}.`,
      `Source: ${dataset.source}.`,
      ...TOURS.map(t => {
        const d = dataset.data_through[t]!;
        return `${t.toUpperCase()}: ${n(d.matches)} matches, ${n(d.first_match)} to ${n(d.last_match)}; rankings to ${n(d.last_ranking)}.`;
      }),
      `Rows: ${Object.entries(dataset.row_counts).map(([k, v]) => `${k} ${v}`).join(', ')}.`,
      `Elo: start ${n(dataset.elo['initial'])}, K = ${n(dataset.elo['k_numerator'])} / (matches + ${n(dataset.elo['k_offset'])})^${n(dataset.elo['k_shape'])}, x${n(dataset.elo['grand_slam_multiplier'])} at Grand Slams; skips ${n(dataset.elo['skipped'])}.`,
      `License: ${dataset.license}. ${dataset.attribution}`,
      '',
      `Filled share, ${table}${category ? ` (${category})` : ''}, by ${table === 'players' ? 'tour' : by}${table === 'players' ? ' (players with at least one match)' : ''}:`,
      ...[...byCol].map(([k, rs]) => `${k}: ${rs.map(r => `${r['period'] ?? 'all'} ${Math.round(Number(r['filled_share']) * 100)}%`).join(', ')}`),
    ];
    const notes = new Notes().add('has_stats: both sides have serve-point statistics; has_game_stats: service games too (needed for hold and break). weekly_lists: ranking lists per year out of 52.');
    let extra: Row = { tables: [], codes: null, column_notes: null };
    if (include_schema) {
      const tables = await schema(db);
      extra = { tables, codes: CODES, column_notes: COLUMN_NOTES };
      lines.push('', 'Tables:', ...tables.map(t => `${t.name}: ${t.columns.map(c => `${c.name} ${c.type}`).join(', ')}`),
        '', 'Column notes:', ...Object.entries(COLUMN_NOTES).map(([k, v]) => `- ${k}: ${v}`),
        '', 'Codes:', ...Object.entries(CODES).map(([k, v]) => `- ${k}: ${Object.entries(v).map(([c, d]) => `${c} = ${d}`).join('; ')}`));
    }
    return ok(lines.join('\n'), { dataset, coverage: cov, ...extra }, notes);
  }));

  // ── 10. run_sql ──
  if (sql) {
    const maxCap = opts.sqlMaxRows ?? 1000;
    const timeoutMs = opts.sqlTimeoutMs ?? 10_000;
    const memoryMb = opts.sqlMemoryMb ?? sqlMemoryMb('2GB');
    const limit = opts.sqlLimit;
    const perMinute = limit ? ` At most ${limit.perMinute} queries a minute: answer several questions in one query where you can.` : '';
    server.registerTool('run_sql', {
      title: 'Run SQL (read-only)',
      description: `One read-only DuckDB SELECT over the tables players, tournaments, matches, player_matches (every match from each player's side: won, player_score, opponent_*, ace/svpt/... for the player, opp_* for the opponent), rankings, elo_ratings, coverage and dataset_info. Player ids are tour-qualified ('atp:104925'). Leave walkovers out of W-L (outcome <> 'walkover'); filter on has_stats / has_game_stats before averaging statistics and never treat NULL as 0. Up to ${maxCap} rows, ${SQL_MAX_BYTES / 1e6} MB, ${timeoutMs / 1000}s.${perMinute} Call data_coverage with include_schema for the columns and codes.`,
      inputSchema: {
        sql: z.string().min(1).max(20_000).describe('A single SELECT (WITH … SELECT is fine).'),
        max_rows: z.number().int().min(1).max(maxCap).default(Math.min(200, maxCap)),
      },
      outputSchema: out({ columns: z.array(z.string()), rows: z.array(z.record(z.string(), any)), row_count: z.number(), truncated: z.boolean() }),
      annotations: { title: 'Run SQL (read-only)', ...readOnly },
    }, async ({ sql, max_rows }) => run(async db => {
      const wait = limit?.take() ?? 0;
      if (wait > 0) {
        return fail(`run_sql takes ${limit!.perMinute} queries a minute per caller. Try again in ${Math.ceil(wait / 1000)}s, or answer with the other tools.`);
      }
      const { columns, rows, cut } = await db.readOnlyQuery(
        sql, { maxRows: max_rows, timeoutMs, memoryMb, maxBytes: SQL_MAX_BYTES }, opts.sqlMaxPending,
      );
      const shown = rows.slice(0, 100);
      const cell = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));
      const text = [
        `${rows.length} row${rows.length === 1 ? '' : 's'}${cut ? ` (cut at ${cut === 'rows' ? max_rows : `${SQL_MAX_BYTES / 1e6} MB`}; there are more)` : ''}.`,
        columns.join('\t'),
        ...shown.map(row => columns.map(c => cell(row[c])).join('\t')),
        ...(rows.length > shown.length ? [`(${rows.length - shown.length} more rows in structuredContent)`] : []),
      ].join('\n');
      const notes = new Notes()
        .add(cut === 'rows' && `Only the first ${max_rows} rows came back: aggregate in SQL rather than paging through raw rows.`)
        .add(cut === 'size' && `Only the first ${rows.length} rows came back, as an answer holds at most ${SQL_MAX_BYTES / 1e6} MB: aggregate in SQL or select fewer columns.`);
      return ok(text, { columns, rows, row_count: rows.length, truncated: cut !== null }, notes);
    }));
  }

  return server;
}
