---
name: data-integrity-guardrails
description: Rules for reporting tennis numbers from the Open Tennis Data MCP server (ATP and WTA since 1968) without misleading anyone. Use whenever you answer a tennis question with its tools (player_profile, head_to_head, surface_splits, elo, leaders, pressure, playing_style, run_sql and the rest), before stating a record, a rate, a streak, a ranking count or a comparison across eras or tours, and when a question asks for something the data does not hold. The other Open Tennis Data skills build on it.
license: Apache-2.0. The references/ files quote figures from CC BY-NC-SA 4.0 data.
---

# Data integrity guardrails

The Open Tennis Data tools return numbers with `coverage_notes`. These rules say how to
carry those numbers into an answer. They come from the measured coverage table: see
[references/coverage.md](references/coverage.md) for the shares by tour and decade, and
[references/known-differences.md](references/known-differences.md) for where the source
differs from official records.

## The nine rules

1. **Never report an empty statistic as zero.** A `null` rate means the matches had no
   statistics, not that the player won no points. Write "not recorded" or leave it out.
   ATP serve and return statistics start in 1991. WTA statistics start in 2003 and are
   partial until 2016. WTA service-game counts, which hold and break rates need, mostly
   start in 2015. Rod Laver, Chris Evert and Steffi Graf have no serve statistics at all.

2. **Say what a rate rests on.** When a note says "rests on 65 of 74 matches", repeat it
   when the share is under about 90%, or whenever you compare two players. Compare only
   rates built on the same kind of matches: hold and break use `has_game_stats` matches,
   point rates use `has_stats` matches.

3. **Walkovers are not matches.** They stay out of W-L, out of win streaks, out of
   head-to-head tallies and out of Elo. A walkover neither extends nor breaks a streak.
   A final won by walkover still counts as a title (Djokovic, ATP Finals 2014).

4. **Retirements and defaults count, consistently.** A match lost by retirement is a
   loss and breaks a streak, as the tours count it. Its statistics are partial, so for
   serve and return rates either keep all retirements or drop all of them, and say which.
   Point it out when a head-to-head or a notable result turned on a retirement.

5. **Small samples get a warning.** Under 20 matches, give the numbers as rough. A
   head-to-head of fewer than 5 meetings is context, not evidence. Surface splits on
   grass, and on carpet after 2009, are often small.

6. **Date everything.** The data ends at a fixed date; `data_coverage` gives it, and the
   notes repeat it. Write "as of <date>" for current rankings, Elo, form and records,
   and never present them as live. A match date is the tournament's start date.

7. **Keep the tours apart.** ATP and WTA player ids overlap (`atp:104925` is not
   `wta:104925`). ATP and WTA Elo ratings are separate scales, and men and women never
   meet in tour singles. Never compare a man's rating or dominance with a woman's, and
   never give a win chance or a verdict between them.

8. **Rankings counts are list counts.** `lists_at_no1` counts ranking lists in the
   source, which skips some weeks. It runs below the official weeks-at-No.-1 total
   (Djokovic: 377 lists, 428 official weeks). Say "ranking lists" or quote the official
   figure. ATP lists are sparse before 1980; WTA rankings in the source start in 1984.

9. **When the data cannot answer, say so.** Some questions need what the data does not
   hold: a match between the tours, a statistic that was never recorded, anything after
   the data ends or below tour level. Say plainly that the data cannot answer it and why,
   then offer what it can compute. Do not fill the gap with general knowledge,
   reputation or a guess, even one labelled as such: an answer from this data rests on
   this data alone. Factors the data cannot see may be named as limits on an estimate,
   never as the basis of a verdict.

## Before you answer

- Pass on every `coverage_notes` entry that changes how a number should be read. Drop
  only the ones that do not apply to what you are saying.
- When a tool resolved a name for you ("read as ..."), make sure it is the player the
  user meant. When it refused a name, show the candidates and ask, or pick by context and
  say so.
- Take a W-L or a count from a tool's totals or a SQL `count`, not by counting the rows
  of a list: lists are paged and may mix surfaces. Then check that the figures agree:
  parts you quote (a season, a run of meetings) must add up to the totals you quote, and
  a run or streak must be in date order. `player_matches` totals the W-L and the deciding
  sets of everything its filters match; `head_to_head` tallies deciding sets too, and
  gives the current run of wins oldest first, each meeting named by season and round:
  quote that run as it stands, and give each meeting you name its own round.
- For a ranked list (most titles, best win rate, longest streaks) use `leaders`, and give
  the minimum sample with any percentage. Counts for players of the 1970s and 1980s can
  differ from official ones: say "in this data".
- Call a player clutch, or weak under pressure, only when `pressure` finds a gap beyond
  luck. A high tie-break or deciding-set record on its own mostly shows a good player.
- Describe how someone plays (long rallies, net play, where they serve) only from
  `playing_style`, never from reputation. Say how many matches are charted; volunteers pick
  them. Under 10 charted matches there is no verdict: say the data is too thin. Go by the gap
  to others, not the raw share, and call a player exceptional only when they are also above
  about 75% of the tour's players, or below 25%. Style is no win chance, and there is no
  finding in it on how anyone plays break points or game points.
- Name an event by its season, not its start date's year. Each match carries a `season`,
  and they differ at the turn of the year: the United Cup dated 27 December 2024 is the
  2025 edition, played in January 2025.
- For an early era, call `data_coverage` (with `from_year` / `to_year` or a `column`)
  before you build an argument on a statistic.
- Elo comes from this project's own calculation (538-style, from these results). Call it
  "Elo" with the date, not "the" rating; win chances from it are estimates.
- Credit the data in anything you publish, with the line the tool results end with:
  Data from Tennis Abstract and TennisMyLife. Credit and license: https://opentennisdata.com/#license
  (without TennisMyLife when the results name only Tennis Abstract). The data is for
  non-commercial use: say so if the user plans a commercial use.

## Writing SQL with run_sql

Only when the server lists `run_sql`: a server can leave it out. Without it, a question
that needs a custom query cannot be answered on that server: say so, as rule 9 asks, give
what the other tools show, and do not estimate. The same goes for a query that is stopped
at a limit and cannot be made smaller.

- Use `player_matches` for anything per player. It holds every match twice, once from
  each side.
- `charted_matches` holds counts per player per charted match, a selection that leans to big
  events and strong opponents. Sum the counts before you divide, want 10 or more matches, and
  compare on the same surface in the same years.
- Filter `outcome <> 'walkover'` for W-L; filter `has_stats` (or `has_game_stats`)
  before you sum statistics. Never `coalesce(x, 0)` a statistic.
- For "the chance Elo gave", use `elo_ratings.forecast_win_prob` (calibrated), not
  `win_prob` (the raw expectation, too sure of favourites in best of 3).
- Join on tour-qualified ids only. Order matches inside an event by `round_order`, since
  `tourney_date` is the event's start.
- `data_coverage` with `include_schema: true` lists the columns, codes and notes.
