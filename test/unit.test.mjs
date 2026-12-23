// Tests that need no data: event linking and the Elo maths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkEvents } from '../dist/events.js';
import { judge } from '../dist/pressure.js';
import { bestOf5, eloWinProb } from '../dist/tennis.js';

const ed = (tour, id, name, year, date, category = 'tour') =>
  ({ tournament_id: `${tour}:${id}`, tour, tourney_id: id, tourney_name: name, year, tourney_date: date, category });

test('codes with and without leading zeros are one event', () => {
  const links = linkEvents([
    ed('atp', '2015-404', 'Indian Wells Masters', 2015, '2015-03-12', 'masters'),
    ed('atp', '2016-M006', 'Indian Wells Masters', 2016, '2016-03-10', 'masters'),
    ed('atp', '2021-0404', 'Indian Wells Masters', 2021, '2021-10-07', 'masters'),
  ]);
  assert.equal(new Set(links.map(l => l.event_id)).size, 1);
  assert.equal(links[0].event_id, 'atp:indian-wells-masters');
});

test('renames pinned by rule: Key Biscayne is Miami', () => {
  const links = linkEvents([
    ed('wta', '1995-W-WT-USA-05A-1995', 'Key Biscayne', 1995, '1995-03-17'),
    ed('wta', '2000-W-T1-USA-02A-2000', 'Miami', 2000, '2000-03-22', 'masters'),
    ed('wta', '2024-902', 'Miami', 2024, '2024-03-19', 'masters'),
  ]);
  assert.deepEqual([...new Set(links.map(l => l.event_id))], ['wta:miami']);
});

test('two events sharing a name in one season stay apart', () => {
  const links = linkEvents([
    ed('wta', '2004-A', 'Tokyo', 2004, '2004-02-01', 'masters'),
    ed('wta', '2004-B', 'Tokyo', 2004, '2004-10-01'),
    ed('wta', '2005-C', 'Tokyo', 2005, '2005-01-31', 'masters'),
    ed('wta', '2005-D', 'Tokyo', 2005, '2005-10-03'),
  ]);
  const id = Object.fromEntries(links.map(l => [l.tournament_id, l.event_id]));
  assert.notEqual(id['wta:2004-A'], id['wta:2004-B']);
  assert.equal(id['wta:2004-A'], id['wta:2005-C']);
  assert.equal(id['wta:2004-B'], id['wta:2005-D']);
});

test('the same event on both tours keeps two ids', () => {
  const links = linkEvents([
    ed('atp', '2019-540', 'Wimbledon', 2019, '2019-07-01', 'grand_slam'),
    ed('wta', '2019-540', 'Wimbledon', 2019, '2019-07-01', 'grand_slam'),
  ]);
  assert.deepEqual(links.map(l => l.event_id).sort(), ['atp:wimbledon', 'wta:wimbledon']);
});

test('Elo win chance and best of 5', () => {
  assert.equal(eloWinProb(2000, 2000), 0.5);
  assert.ok(Math.abs(eloWinProb(2100, 2000) - 0.64) < 0.01);
  assert.ok(Math.abs(bestOf5(0.5) - 0.5) < 1e-9);
  for (const p of [0.55, 0.7, 0.9]) assert.ok(bestOf5(p) > p, `best of 5 favours the better player at ${p}`);
  for (const p of [0.1, 0.3]) assert.ok(bestOf5(p) < p);
});

test('pressure verdicts: past the luck margin, within it, or too few to say', () => {
  // 100 tie-breaks at an expected 50%: one standard error is 5, the margin 9.8.
  const at = won => judge('tiebreaks', won, 100, 50, 25);
  assert.equal(at(50).luck_margin, 9.8);
  assert.deepEqual([at(59).verdict, at(60).verdict, at(41).verdict, at(40).verdict], ['within_luck', 'above', 'within_luck', 'below']);
  assert.deepEqual([at(60).pct, at(60).expected_pct, at(60).difference, at(60).lost], [60, 50, 10, 40]);
  assert.equal(judge('finals', 15, 19, 9.5, 4.75).verdict, 'too_few', 'under 20 results');
  assert.equal(judge('after_two_sets_down', 7, 33, 2.9, 2.6).verdict, 'too_few', 'under 5 expected wins');
  assert.deepEqual([judge('finals', 0, 0, 0, 0).pct, judge('finals', 0, 0, 0, 0).verdict], [null, 'none'], 'nothing is empty, not zero');
});
