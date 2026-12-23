import type { Row, TennisDb } from './db.js';
import { coverage, datasetMeta } from './tennis.js';

// Writes skills/data-integrity-guardrails/references/coverage.md from the
// coverage table of a built database, so the guardrails quote measured
// shares, not guesses. Run on every release: `opentennisdata coverage-report`.

const share = (r: Row | undefined) => (r ? `${Math.round(Number(r['filled_share']) * 100)}%` : '–');

function table(rows: Row[], periods: (number | null)[], cols: string[], label: (c: string) => string) {
  const head = `| | ${periods.map(p => (p === null ? 'all' : `${p}s`)).join(' | ')} |`;
  const sep = `|---|${periods.map(() => '---:').join('|')}|`;
  const body = cols.map(c => `| ${label(c)} | ${periods.map(p => share(rows.find(r => `${r['tour']} ${r['column_name']}` === c && (r['period'] ?? null) === p))).join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

export async function coverageReport(db: TennisDb): Promise<string> {
  const meta = await datasetMeta(db);
  const decades = [1960, 1970, 1980, 1990, 2000, 2010, 2020];
  const matchCols = ['has_stats', 'has_game_stats', 'minutes', 'winner_rank', 'winner_seed', 'winner_age', 'winner_ht', 'winner_hand'];
  const m = await coverage(db, { table: 'matches', by: 'decade' });
  const wtaYears = await coverage(db, { table: 'matches', tour: 'wta', by: 'year', from_year: 2000, to_year: 2017 });
  const atpYears = await coverage(db, { table: 'matches', tour: 'atp', by: 'year', from_year: 1988, to_year: 1993 });
  const rk = await coverage(db, { table: 'rankings', by: 'decade' });
  const pl = await coverage(db, { table: 'players', by: 'decade' });
  const yearsRow = (rows: Row[], col: string) => rows.filter(r => r['column_name'] === col)
    .map(r => `${r['period']} ${share(r)}`).join(', ');
  const lines = [
    '# Coverage, measured',
    '',
    `Generated from the coverage table of Open Tennis Data ${meta['version'] ?? ''} (built ${meta['built_at'] ?? ''}).`,
    `Source: ${meta['source'] ?? ''}. ${meta['attribution'] ?? ''}`,
    '',
    `Data ends: ATP matches ${meta['atp_last_match'] ?? '–'} and rankings ${meta['atp_last_ranking'] ?? '–'}; WTA matches ${meta['wta_last_match'] ?? '–'} and rankings ${meta['wta_last_ranking'] ?? '–'}. Match dates are tournament start dates. Another copy can end on other dates: \`data_coverage\` gives them.`,
    '',
    'Shares are of tour-level main-draw matches (version 1 holds nothing else). `has_stats`: both players have serve-point counts. `has_game_stats`: service games too, which hold and break rates need.',
    '',
    '## Matches, by decade',
    '',
    table(m, decades, ['atp', 'wta'].flatMap(t => matchCols.map(c => `${t} ${c}`)), c => c.replace(' ', ': ')),
    '',
    '## Where statistics start',
    '',
    `- ATP has_stats by year: ${yearsRow(atpYears, 'has_stats')}.`,
    `- WTA has_stats by year: ${yearsRow(wtaYears, 'has_stats')}.`,
    `- WTA has_game_stats by year: ${yearsRow(wtaYears, 'has_game_stats')}.`,
    '',
    '## Rankings: weekly lists per year, out of 52',
    '',
    table(rk, decades.slice(0), ['atp weekly_lists', 'wta weekly_lists'], c => c.split(' ')[0]!.toUpperCase()),
    '',
    '## Player fields (players with at least one match)',
    '',
    table(pl, [null], ['atp', 'wta'].flatMap(t => ['dob', 'hand', 'height_cm', 'country', 'wikidata_id'].map(c => `${t} ${c}`)), c => c.replace(' ', ': ')),
    '',
  ];
  return lines.join('\n');
}
