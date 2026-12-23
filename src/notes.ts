// Coverage notes: what every tool result says about thin data, so an agent
// never reads a missing number as a zero or a short sample as a trend.
// Written from the measured coverage table (see data_coverage).

// The short credit every result ends with. The license asks for Jeff Sackmann and
// the license itself by name, and lets a link carry both: the linked section must.
export const FULL_CREDIT_URL = 'https://opentennisdata.com/#license';
const creditTo = (who: string) => `Data from ${who}. Credit and license: ${FULL_CREDIT_URL}`;
export const ATTRIBUTION = creditTo('Tennis Abstract');
// For a database that also holds TennisMyLife's rows (dataset_info says so):
// its author gave permission on condition of this credit.
export const ATTRIBUTION_WITH_TML = creditTo('Tennis Abstract and TennisMyLife');
export const creditLine = (meta: Record<string, string>) => (meta['tennismylife'] ? ATTRIBUTION_WITH_TML : ATTRIBUTION);

export const ELO_NOTE = 'Elo is calculated by Open Tennis Data from these results (538-style; data_coverage has the method). '
  + 'ATP and WTA ratings are separate scales: never compare a man\'s rating with a woman\'s.';

export const SMALL_SAMPLE = 20;

export class Notes {
  private readonly list: string[] = [];

  add(note: string | false | null | undefined) {
    if (note && !this.list.includes(note)) this.list.push(note);
    return this;
  }

  /** Serve/return rates: how many of the matches they rest on. */
  stats(o: { matches: number; withStats: number; withGameStats?: number; tour: string; firstYear?: number | null }) {
    if (o.matches === 0) return this;
    if (o.withStats === 0) {
      return this.add(`None of these ${o.matches} matches has serve/return statistics (${o.tour === 'atp'
        ? 'ATP tour-level statistics start in 1991'
        : 'WTA statistics start in 2003 and are partial until 2016'}). Those rates are empty, not zero.`);
    }
    if (o.withStats < o.matches) {
      this.add(`Serve/return rates rest on the ${o.withStats} of ${o.matches} matches that have statistics (${Math.round((100 * o.withStats) / o.matches)}%).`);
    }
    if (o.withGameStats !== undefined && o.withGameStats < o.withStats) {
      this.add(`Hold and break rates rest on the ${o.withGameStats} matches that also count service games${
        o.tour === 'wta' && (o.firstYear ?? 9999) < 2015 ? ' (WTA matches before 2015 mostly lack them)' : ''}.`);
    }
    return this;
  }

  sample(n: number, what = 'matches') {
    if (n > 0 && n < SMALL_SAMPLE) this.add(`Small sample: ${n} ${what}. Treat rates as rough, not as a trend.`);
    return this;
  }

  dataEnd(meta: Record<string, string>, tour: string) {
    const m = meta[`${tour}_last_match`], r = meta[`${tour}_last_ranking`];
    if (m) this.add(`The ${tour.toUpperCase()} data ends at ${m} (tournament start dates)${r ? `, rankings at ${r}` : ''}: say "as of" that date; nothing later is in it.`);
    if (m && r && Date.parse(m) - Date.parse(r) > 45 * 864e5) {
      this.add(`Weekly rankings stop at ${r}, well before the matches: a current rank, a best rank or a time at No. 1 is as of ${r}, and a later one is not in this data.`);
    }
    return this;
  }

  /** A filter on the opponent's rank passes over matches that have no rank: name the events left without any. */
  noRanks(meta: Record<string, string>, tour: string, f: { opponent_rank_max?: number; year?: number }) {
    if (!f.opponent_rank_max || !meta['tennismylife']) return this;
    const events = ((JSON.parse(meta['tennismylife']) as { ranks_dropped?: string[] }).ranks_dropped ?? [])
      .filter(e => e.startsWith(tour.toUpperCase()) && (!f.year || e.endsWith(String(f.year))));
    if (events.length) this.add(`A rank filter leaves out matches with no rank on record. That includes all of ${events.join(', ')}: the ranks in the source are from a later week, so they were left empty.`);
    return this;
  }

  rankingGaps(tour: string, thin: { year: number; lists: number }[]) {
    if (!thin.length) return this;
    const ys = thin.map(t => t.year);
    return this.add(`The ${tour.toUpperCase()} ranking files are thin in ${compactYears(ys)} (fewer than 40 lists a year), so counts of ranking lists (at No. 1, in the top 10) run below official week totals. Gaps are gaps in the source, not weeks out of the rankings.`);
  }

  /** Counts of ranking lists are not official week counts. */
  listCounts(atNo1: unknown) {
    if (Number(atNo1 ?? 0) > 0) {
      this.add('Ranking-list counts are lists in the source, which skips some weeks (and had none while rankings were frozen in 2020): official weeks-at-No.-1 totals are higher and are not in this data. Say "ranking lists", not weeks; quote an official total only with its source.');
    }
    return this;
  }

  /** The source files some events under a season other than their start
   *  date's year (late-December starts open the next season; a few January
   *  starts close the last one): say so, with an example from these matches. */
  seasons(matches: { date?: unknown; season?: unknown; tournament?: unknown }[]) {
    const m = matches.find(x => x.season != null && x.date != null && Number(x.season) !== Number(String(x.date).slice(0, 4)));
    if (m) this.add(`Match dates are tournament start dates, and some events belong to a season other than their start date's year: ${m.tournament} dated ${m.date} is the ${m.season} edition. Name such a match by its season (the season field), not its start date's year.`);
    return this;
  }

  walkovers(n: number) {
    if (n > 0) this.add(`${n} walkover${n === 1 ? '' : 's'} listed but not counted in W-L, as the tours do.`);
    return this;
  }

  get(): string[] {
    return [...this.list];
  }
}

function compactYears(ys: number[]): string {
  const out: string[] = [];
  let start = ys[0]!, prev = ys[0]!;
  for (const y of [...ys.slice(1), NaN]) {
    if (y === prev + 1) { prev = y; continue; }
    out.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = y; prev = y;
  }
  return out.join(', ');
}

/** The footer every text result ends with. */
export function footer(notes: string[], credit = ATTRIBUTION): string {
  return `${notes.length ? `\n\nNotes:\n${notes.map(n => `- ${n}`).join('\n')}` : ''}\n\n${credit}`;
}
