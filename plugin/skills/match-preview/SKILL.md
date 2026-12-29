---
name: match-preview
description: Build a pre-match preview for two ATP or two WTA players from the Open Tennis Data MCP server, covering form, surface splits for career and the last 52 weeks, serve and return, break points, playing styles, head to head by surface and an Elo forecast, with small-sample warnings. Use when someone asks to preview, scout or break down a match-up, or asks "who wins X vs Y on clay?".
license: Apache-2.0
---

# Match preview

A one-page brief on a match between two players of the same tour, on a given surface
(and best of 3 or 5, if known). Follow
[data-integrity-guardrails](../data-integrity-guardrails/SKILL.md) throughout.

## Gather

Run these calls; they are independent, so run them together where you can.

1. **Who.** `player_profile` for each player. Check both are the players meant and on the
   same tour; if a name was ambiguous, settle it first with `search_players`.
   Keep: age, hand, current rank, latest Elo, titles, and the end date of the data.
2. **Surface, career and current.** `surface_splits` for each player twice: the career
   (`period: "career"`), then `period: "last_52_weeks"`. Read the row for the match
   surface:
   - win % against the player's own baseline (`vs_own_baseline`);
   - hold %, break %, serve and return points won against the tour average on that
     surface (`vs_tour_average`);
   - break points saved and converted.
3. **Head to head.** `head_to_head` for the pair. Note the surface split, finals,
   deciding sets, the current run of wins and any retirements or walkovers. Add
   `surface` for the meetings on this surface.
4. **Forecast.** `elo` with `player` and `opponent`, on the latest ratings. Read the
   match surface, best of 3 or best of 5.
5. **Form.** `player_matches` for each player: the last 10 to 15 matches
   (`since` 12 months before the data's end). Add `opponent_rank_max: 10` for record
   against the top 10. Use `include_stats: true` only if you need the match-level
   numbers. For a record over a stretch (this season on the surface, say), call it again
   with `surface` and `since` and quote its totals (W-L and deciding sets); never count a
   paged list by hand.
6. **Style.** `playing_style` with `player` and `compare_with`, `since` two or three years
   before the data's end so it shows the players of today. If either has under 10 charted
   matches, widen the years once, then leave the style out and say why. Skip this step if
   the server does not list the tool.

## Write

Lead with the forecast and the two or three things most likely to decide the match. Then:

| Section | What goes in it |
|---|---|
| Snapshot | Rank, Elo (overall and on the surface), age, hand, as-of date |
| Forecast | Elo win chance on the surface, Bo3 or Bo5; call it an estimate |
| Surface | Win % vs own baseline; hold and break vs the tour average; career and last 52 weeks side by side |
| Serve and return | Serve and return points won, first-serve in and won, second-serve won, aces and double faults |
| Style | Only gaps beyond the margin: who plays the longer points and wins them, who comes forward, where each serves; with the number of charted matches |
| Pressure | Break points saved and converted; tiebreaks; deciding sets |
| Head to head | Tally, the surface split, the last three meetings, and why they ended as they did |
| Form | Last 10 to 15 results, wins over top-10 players, any long gap (injury or absence) |
| Caveats | Small samples, missing statistics, the data end date |

## Judgement

- **Current beats career when they disagree.** Show both, but explain the gap (an
  injury year, a surface change, age).
- **Small samples.** Fewer than 20 matches on the surface in the last 52 weeks: say the
  numbers are rough and lean on career and Elo. A head to head under 5 meetings, or
  more than three years old, is context, not evidence.
- **Hold and break are matched pairs.** A player's hold % meets the other's break %.
  Line them up: big server vs weak returner, and so on.
- **Style explains, it does not forecast.** Use it to say what the match may look like (long
  rallies against short ones). It never moves the Elo forecast: added to Elo, it did not
  make forecasts better.
- **No statistics, no stat claims.** Before 1991 (ATP), and before 2016 (WTA, partial
  from 2003), build the preview from results, Elo and head to head alone. Say so.
- **Figures must agree.** This season's record plus the earlier matches in the window
  must equal the 52-week record; the head-to-head meetings you call a run must be in
  date order. Check before you write.
- **The data ends at a fixed date.** Write "as of" it; injuries and results after it
  are not in the data.
- Close with the credit line of the tool results:
  Data from Tennis Abstract and TennisMyLife. Credit and license: https://opentennisdata.com/#license
