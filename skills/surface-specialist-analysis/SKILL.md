---
name: surface-specialist-analysis
description: Judge whether an ATP or WTA player is a clay, grass, hard or carpet specialist, or find the specialists on a surface, with the Open Tennis Data MCP server. Measures each player against their own baseline and against the tour average on that surface, not by raw win rate. Use for "is X a clay-courter?", "best grass players since 2000", "who over-performs indoors?" and similar.
license: Apache-2.0
---

# Surface specialist analysis

A high win rate on clay proves little on its own: great players win on every surface.
A specialist is a player who does **better on one surface than their own level
elsewhere**, and better than the tour does on it. Follow
[data-integrity-guardrails](../data-integrity-guardrails/SKILL.md) throughout.

## One player

1. `surface_splits` with `period: "career"` (or a window: `since` / `until`). Keep
   `tour_level_only: true`.
2. For each surface, read three measures:
   - **Against their own baseline.** `vs_own_baseline` gives win %, hold, break and
     points won on the surface minus the player's all-surface figure in the same window.
   - **Against the tour.** `vs_tour_average` gives the player's figure minus the tour's
     on that surface, over the same dates and levels. Hold and break carry the most
     signal.
   - **Surface Elo.** `elo_by_surface` minus the overall rating. A surface rating well
     above the overall rating marks a specialist. Thin surfaces lag: see below.
3. Call it a specialism only when the measures agree and the sample holds up. As a rule
   of thumb, that means at least 40 matches on the surface and a win % at least 5
   points above the player's own baseline. When the measures disagree, say so.
4. Run it again on `last_52_weeks` when the question is about now, not the career.

## Ranking specialists

If the server lists no `run_sql` (the hosted server at mcp.opentennisdata.com leaves it
out), a ranking across the tour cannot be computed there: say so, judge the players
named with `surface_splits`, and mention that a locally run server adds `run_sql`.

Use `run_sql`. This query ranks ATP clay specialists since 2000 by win % on clay minus
win % on all surfaces:

```sql
WITH s AS (
  SELECT player_id, any_value(player_name) AS name, count(*) AS n, avg(won::INT) AS wr
  FROM player_matches
  WHERE tour = 'atp' AND tour_level AND outcome <> 'walkover' AND year >= 2000 AND surface = 'Clay'
  GROUP BY ALL),
o AS (
  SELECT player_id, avg(won::INT) AS overall, count(*) AS total
  FROM player_matches
  WHERE tour = 'atp' AND tour_level AND outcome <> 'walkover' AND year >= 2000
  GROUP BY ALL)
SELECT s.name, s.n, round(100 * s.wr, 1) AS clay_win_pct, round(100 * o.overall, 1) AS overall_win_pct,
       round(100 * (s.wr - o.overall), 1) AS diff_pp
FROM s JOIN o USING (player_id)
WHERE s.n >= 100 AND o.total >= 250
ORDER BY diff_pp DESC LIMIT 20
```

This ranking surfaces solid clay-courters such as Djere, Delbonis and Volandri. Most of
them won less than half their matches overall. That is the point: specialists stand out
against their own level. To find great players who were also specialists, add
`AND o.overall > 0.6`, or rank by hold and break against the tour average with
`surface_splits` for each candidate.

## Pitfalls to name

- **Surface mix changes over a career and over eras.** Carpet ends in 2009. Grass gets
  about 4 weeks a year, so grass samples are small. The clay season was longer in the
  1970s and 1980s. Compare players within the same window.
- **Level mix.** Clay has many small events. A clay win % built in 250s is not one built
  at Slams and Masters. Split by `category` when it matters.
- **Surface Elo builds slowly.** With few matches a year on a surface, grass above all,
  the surface rating lags the player's real level there. Read it beside the overall
  rating, never alone.
- **Indoor is not a surface in the data.** Indoor hard counts as `Hard`. Say so if asked
  about indoor play.
- **Statistics.** Hold and break exist from 1991 (ATP) and, mostly, 2015 (WTA). Earlier
  specialists can only be judged on results and Elo.
