// One event across years. The source's tournament codes do not stay put:
// ATP Indian Wells is 404 to 2015, M006 2016–2019 and 0404 from 2021, and WTA
// events before 2016 get a new id every year ('W-PM-USA-01A-2012'). Names
// drift too (Key Biscayne -> Miami Masters). So editions are linked two ways,
// within one tour:
//   1. the same code (the year stripped from tourney_id) is the same event,
//      from one edition to the next;
//   2. the same normalized name is the same event, from one edition to the
//      next a few seasons later, unless that would put two editions in one
//      season (two different events that share a name).
// `year` is the season (the source file's year), so an event starting in
// late December belongs to the season it opens.
// A short list of rules (RULES) pins the renames neither link can see, such
// as Key Biscayne -> Miami and the year-end finals.
// event_name is what the latest edition was called (or the rule's name);
// event_id is the tour plus a slug of it ('atp:indian-wells-masters'), with
// the first season appended when two events would share an id.

export interface Edition {
  tournament_id: string;
  tour: string;
  tourney_id: string;
  tourney_name: string;
  year: number;
  tourney_date: string; // YYYY-MM-DD
  category: string;
}

export interface EventLink { tournament_id: string; event_id: string; event_name: string }

const normName = (s: string) =>
  s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const slug = (s: string) => normName(s).replace(/\s+/g, '-') || 'event';

// The code is tourney_id without the year; '0404' and '404' are one code.
const codeOf = (tourneyId: string) => tourneyId.replace(/^\d{4}-/, '').replace(/^0+(?=\d)/, '');

const dayOfYear = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  return Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000);
};

// Codes are stable on the ATP side; old WTA codes were reused for other
// events, so a WTA code link across a longer gap needs the same name too.
const MAX_CODE_GAP: Record<string, number> = { atp: 10, wta: 3 };
const MAX_NAME_GAP = 3;

// Renames the two rules above cannot see. Each rule pins every edition it
// matches to one event, with a fixed id and name.
interface Rule {
  tours: string[];
  slug: string;
  name: string;
  names: RegExp;      // tested against the normalized name
  from?: number;
  to?: number;
  categories?: string[];
  months?: number[];  // 1-12, of the start date
}
const BOTH = ['atp', 'wta'];
const RULES: Rule[] = [
  { tours: BOTH, slug: 'australian-open', name: 'Australian Open', names: /^australian (open|chps|championships)( 2)?$/, categories: ['grand_slam'] },
  { tours: BOTH, slug: 'roland-garros', name: 'Roland Garros', names: /^(roland garros|french open|french championships)$/, categories: ['grand_slam'] },
  { tours: BOTH, slug: 'wimbledon', name: 'Wimbledon', names: /^wimbledon$/, categories: ['grand_slam'] },
  { tours: BOTH, slug: 'us-open', name: 'US Open', names: /^us (open|championships)$/, categories: ['grand_slam'] },
  // Tucson 1974-75, Palm Springs 1976-78, La Quinta 1981-86, Indian Wells since 1987.
  { tours: ['atp'], slug: 'indian-wells-masters', name: 'Indian Wells Masters', names: /^(indian wells( masters)?|la quinta|palm springs|rancho mirage|tuscon)$/, from: 1974 },
  // Delray Beach 1985, Boca West 1986, Key Biscayne 1987-99, Miami since 2000.
  { tours: ['atp'], slug: 'miami-masters', name: 'Miami Masters', names: /^(miami masters|key biscayne)$/, from: 1985 },
  { tours: ['atp'], slug: 'miami-masters', name: 'Miami Masters', names: /^(delray beach|boca west)$/, from: 1985, to: 1986 },
  { tours: ['wta'], slug: 'miami', name: 'Miami', names: /^(miami|key biscayne)$/, from: 1987 },
  { tours: ['wta'], slug: 'miami', name: 'Miami', names: /^delray beach$/, from: 1985, to: 1985, categories: ['masters'] },
  { tours: ['wta'], slug: 'canadian-open', name: 'Canadian Open', names: /^(montreal|toronto|montreal toronto|canadian open)$/, from: 1979, months: [7, 8] },
  // Lyon took over Marseille's code in 2026 (October, not February), and is not
  // the clay event of 2017-24 either.
  { tours: ['atp'], slug: 'marseille', name: 'Marseille', names: /^marseille$/ },
  { tours: ['atp'], slug: 'lyon', name: 'Lyon', names: /^lyon$/, from: 2017, to: 2024 },
  // Olympic singles, a medal event since 1988 (1968 and 1984 were demonstrations).
  { tours: BOTH, slug: 'olympics', name: 'Olympics', names: /.*/, from: 1988, categories: ['olympics'] },
  // The year-end finals under all their names and cities.
  { tours: ['atp'], slug: 'atp-finals', name: 'ATP Finals', names: /^(masters|masters dec|masters cup|tour finals|atp finals)$/, categories: ['tour_finals'] },
  { tours: ['wta'], slug: 'wta-finals', name: 'WTA Finals', names: /^(?!.*(tournament of champions|zhuhai|elite trophy)).*$/, categories: ['tour_finals'] },
];

function ruleFor(e: Edition): Rule | undefined {
  const name = normName(e.tourney_name);
  const month = Number(e.tourney_date.slice(5, 7));
  return RULES.find(r => r.tours.includes(e.tour) && r.names.test(name)
    && (r.from === undefined || e.year >= r.from) && (r.to === undefined || e.year <= r.to)
    && (r.categories === undefined || r.categories.includes(e.category))
    && (r.months === undefined || r.months.includes(month)));
}

export function linkEvents(editions: Edition[]): EventLink[] {
  const parent = new Map<string, string>();
  const years = new Map<string, Set<number>>();
  const pinned = new Map<string, string>(); // root -> rule key
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let y = x;
    while (parent.get(y) !== r) { const n = parent.get(y)!; parent.set(y, r); y = n; }
    return r;
  };
  // Automatic links never touch an event a rule has pinned: the rule says
  // exactly which editions belong to it.
  const union = (a: string, b: string, requireDisjointYears: boolean, byRule = false) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (!byRule && (pinned.has(ra) || pinned.has(rb))) return;
    const ya = years.get(ra)!, yb = years.get(rb)!;
    if (requireDisjointYears) for (const y of yb) if (ya.has(y)) return;
    parent.set(rb, ra);
    for (const y of yb) ya.add(y);
    years.delete(rb);
  };

  for (const e of editions) {
    parent.set(e.tournament_id, e.tournament_id);
    years.set(e.tournament_id, new Set([e.year]));
  }

  // 0. The named events.
  const named = new Map<string, Rule>();
  const firstOf = new Map<string, string>();
  for (const e of editions) {
    const r = ruleFor(e);
    if (!r) continue;
    const key = `${e.tour}:${r.slug}`;
    named.set(key, r);
    const first = firstOf.get(key);
    if (first === undefined) { firstOf.set(key, e.tournament_id); pinned.set(e.tournament_id, key); }
    else union(first, e.tournament_id, false, true);
  }

  const groups = (key: (e: Edition) => string) => {
    const out = new Map<string, Edition[]>();
    for (const e of editions) out.set(key(e), [...(out.get(key(e)) ?? []), e]);
    for (const g of out.values()) g.sort((a, b) => a.tourney_date.localeCompare(b.tourney_date));
    return out.values();
  };

  // 1. Same code, edition to next edition, within the tour's gap; a longer
  //    gap needs the same name as well.
  for (const g of groups(e => `${e.tour}|${codeOf(e.tourney_id)}`)) {
    for (let i = 1; i < g.length; i++) {
      const a = g[i - 1]!, b = g[i]!;
      if (b.year - a.year <= (MAX_CODE_GAP[b.tour] ?? 3) || normName(a.tourney_name) === normName(b.tourney_name)) {
        union(a.tournament_id, b.tournament_id, false);
      }
    }
  }

  // 2. Same name, each edition to the edition of the latest earlier season
  //    (at most MAX_NAME_GAP back) held nearest in the calendar, never two
  //    editions in one season. Two events sharing a name (two Tokyos) keep
  //    their own weeks, so they stay apart.
  for (const g of groups(e => `${e.tour}|${normName(e.tourney_name)}`)) {
    for (const b of g) {
      const earlier = g.filter(a => a.year < b.year && b.year - a.year <= MAX_NAME_GAP);
      if (earlier.length === 0) continue;
      const lastYear = Math.max(...earlier.map(a => a.year));
      const d = dayOfYear(b.tourney_date);
      const dist = (a: Edition) => { const x = Math.abs(dayOfYear(a.tourney_date) - d); return Math.min(x, 365 - x); };
      const a = earlier.filter(x => x.year === lastYear).sort((x, y) => dist(x) - dist(y))[0]!;
      union(a.tournament_id, b.tournament_id, true);
    }
  }

  // Name each event: the rule's name, else what its latest edition was called.
  const members = new Map<string, Edition[]>();
  for (const e of editions) {
    const r = find(e.tournament_id);
    members.set(r, [...(members.get(r) ?? []), e]);
  }
  const info = [...members].map(([root, es]) => {
    const latest = es.reduce((a, b) => (b.tourney_date > a.tourney_date ? b : a));
    const first = es.reduce((a, b) => (b.tourney_date < a.tourney_date ? b : a));
    const rule = pinned.has(root) ? named.get(pinned.get(root)!) : undefined;
    const name = rule?.name ?? latest.tourney_name;
    return { root, base: `${latest.tour}:${rule?.slug ?? slug(name)}`, name, latest, firstYear: first.year, pinned: !!rule };
  });
  // Where two events would share an id, the named one or else the one held
  // most recently keeps it; the others get their first season appended.
  const byBase = new Map<string, typeof info>();
  for (const i of info) byBase.set(i.base, [...(byBase.get(i.base) ?? []), i]);
  const idOf = new Map<string, { id: string; name: string }>();
  const used = new Set<string>();
  for (const list of byBase.values()) {
    list.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.latest.tourney_date.localeCompare(a.latest.tourney_date));
    list.forEach((i, n) => {
      let id = n === 0 ? i.base : `${i.base}-${i.firstYear}`;
      for (let k = 2; used.has(id); k++) id = `${i.base}-${i.firstYear}-${k}`;
      used.add(id);
      idOf.set(i.root, { id, name: i.name });
    });
  }
  return editions.map(e => {
    const ev = idOf.get(find(e.tournament_id))!;
    return { tournament_id: e.tournament_id, event_id: ev.id, event_name: ev.name };
  });
}
