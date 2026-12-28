---
name: prime-versus-prime
description: Compare two ATP players (or two WTA players) of different eras, each at their peak, with the Open Tennis Data MCP server. Covers the best 52-week Elo stretch overall and per surface, dominance over that era's top 10, hold and break against that era's tour average, and an estimated win chance per surface for best of 3 and best of 5, with what the numbers cannot see. Use for "Federer at his best vs Sinner at his best on grass", "prime Graf vs prime Serena", "greatest peak ever" and similar what-ifs.
license: Apache-2.0
---

# Prime versus prime

A what-if between two players at their best. The answer is an estimate built from how
each player dominated their own era. It is not a measurement of who was better in some
absolute sense. Say so. Follow
[data-integrity-guardrails](../data-integrity-guardrails/SKILL.md) throughout.

**Within one tour only.** ATP and WTA Elo are separate scales, and men and women never
meet in tour singles, so the data cannot say who would win between a man and a woman.
If asked, say that and why. Give no verdict, not even one from general knowledge, and do
not rank one player's dominance over their tour above the other's. Offer two same-tour
comparisons instead.

## Five steps

1. **Find each peak.** Call `elo` with `player`, `opponent` and `use_best_52_weeks: true`.
   It returns each player's best 52-week average, overall and per surface, with its
   dates and W-L. Use the overall window as "the prime" unless the user names a year or
   a surface.

2. **Measure dominance over their own era.**
   - Rating gap to the field: call `elo` with `tour`, `top: 12` and
     `date` = the end of each player's best window. The list holds everyone who played
     in the 52 weeks before the date. Drop anyone whose last match was more than about
     six months earlier: retired or long injured, like Agassi in August 2007. Then
     compare the player's rating with the mean of the rest of the top 10. A big gap to a
     weak field and a small gap to a strong one are different stories: say which this
     is.
   - Hold and break: call `surface_splits` with `since` / `until` = the window. Read
     `vs_tour_average` on the surface in question. Before 1991 there are no hold and
     break figures; use win % and Elo alone, and say so.

3. **Estimate the match.** Read the comparison rows from step 1: the win chance on each
   surface, best of 3 and best of 5. Surface chances blend the overall and surface
   ratings and are calibrated on past matches (`elo_calibration`). Write them as
   estimates ("about 3 in 4"), never as a verdict.

4. **Say what the numbers cannot see.** Name the factors that matter for this pair:
   - rackets and strings (wood to graphite to polyester);
   - court speed and balls (Wimbledon grass slowed around 2001-02; the
     clay-to-hard shift);
   - the depth of each era's field;
   - fitness and sports science;
   - rule changes (tiebreaks in final sets);
   - Elo measures dominance over contemporaries, not absolute level.

   Ratings of different eras sit on a scale shaped by each era's competition, so a
   cross-era gap is softer than a same-era gap.

5. **Use the real head to head as context, not the verdict.** If their careers
   overlapped, call `head_to_head` and say when they met: one at their peak, the other
   young or old. If they never met, say so.

## Watch out for

- **Thin surfaces.** A best 52 weeks on grass rests on 10 to 15 matches, and a surface
  rating builds slowly, so a grass "prime" often falls after the real one. Lean on the
  blend the tool reports; show the raw surface ratings only as supporting detail.
- **A short peak against a long one.** A 52-week stretch rewards a single great season.
  If the user means a longer prime, use `player_profile` year-end Elo to describe its
  length too.
- **Recent players' windows may still be open.** If the window ends at the end of the
  data, say the peak may not be over.

## Shape of the answer

1. A headline, such as: "Estimate: Federer (2006-07) would beat Sinner (2025-26) on
   grass in best of 5 about 3 times in 4."
2. A small table: each player's window, overall and surface Elo, W-L in the window, gap
   to the rest of the top 10, and hold and break against the tour.
3. Win chances by surface, best of 3 and best of 5.
4. What the numbers cannot see: three or four bullets for this pair.
5. The real head to head, if any.
6. As-of date and the credit line of the tool results:
   Data from Tennis Abstract and TennisMyLife. Credit and license: https://opentennisdata.com/#license
