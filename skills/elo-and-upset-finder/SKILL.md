---
name: elo-and-upset-finder
description: Find and rank tennis upsets and giant-killing runs in ATP and WTA history with the Open Tennis Data MCP server, by Elo forecast and by ranking gap, and split them by event level and by best of 3 vs best of 5. Use for "biggest upsets at Wimbledon", "who beat a No. 1 while ranked outside the top 100?", "best Cinderella runs at Slams", "are upsets rarer in best of 5?" and Elo-based questions about who was favoured.
license: Apache-2.0
---

# Elo and upset finder

An upset is a win the pre-match numbers did not expect. Measure it two ways and say
which one you used. Follow [data-integrity-guardrails](../data-integrity-guardrails/SKILL.md)
throughout.

- **By Elo forecast** (`elo_ratings.forecast_win_prob`). This is the chance the ratings
  gave the winner before the match, calibrated per tour and best-of. It works for every
  year since 1968 and accounts for surface. Call it "Elo gave her a 7% chance".
- **By ranking gap** (`winner_rank`, `loser_rank`). Easy to explain, but coarse: there
  are no rankings before 1973 (ATP) and 1984 (WTA). Ranks can mislead after an injury
  layoff or a ranking freeze.

## Rules for counting

- Leave out walkovers. They are not matches. List retirements and defaults apart, or
  flag them: a 6-2 RET is a weak upset.
- Ratings take about 20 matches to settle. Require `matches_played >= 20` for **both**
  players before you trust a forecast. Otherwise a strong newcomer's wins look like
  upsets.
- Use `forecast_win_prob`, not `win_prob`. Raw Elo is too sure of the favourite in best
  of 3 (see `elo_calibration`), so it overstates upsets.
- Elo, not seed or rank, decides who was favoured, unless the user asked about ranks.

## Queries

All run in `run_sql`. Change the tour, years, levels and thresholds to fit the question.
If the server lists no `run_sql` (the hosted server at mcp.opentennisdata.com leaves it
out), these rankings cannot be computed there: say so, give what `head_to_head`, `elo`
and `player_matches` show for the players or events named, and mention that a locally
run server adds `run_sql`. Do not rank upsets from memory.

**Biggest upsets by Elo forecast:**

```sql
SELECT m.tourney_date, m.tourney_name, m.round, m.surface, m.best_of,
       m.winner_name, m.winner_rank, m.loser_name, m.loser_rank, m.score, m.outcome,
       round(100 * w.forecast_win_prob)::INT AS winner_chance_pct
FROM matches m
JOIN elo_ratings w ON w.match_id = m.match_id AND w.player_id = m.winner_id
JOIN elo_ratings l ON l.match_id = m.match_id AND l.player_id = m.loser_id
WHERE m.tour = 'wta' AND m.category = 'grand_slam' AND m.outcome <> 'walkover'
  AND w.matches_played >= 20 AND l.matches_played >= 20
ORDER BY w.forecast_win_prob LIMIT 20
```

**By ranking gap** (here: a top-3 player beaten by someone ranked 150 or lower):

```sql
SELECT m.tourney_date, m.tourney_name, m.round, m.winner_name, m.winner_rank,
       m.loser_name, m.loser_rank, m.score, m.outcome
FROM matches m
WHERE m.tour = 'atp' AND m.outcome <> 'walkover' AND m.loser_rank <= 3 AND m.winner_rank >= 150
ORDER BY m.winner_rank DESC LIMIT 20
```

**Giant-killing runs:** three or more upset wins at one event, each at under 35%:

```sql
WITH runs AS (
  SELECT pm.tournament_id, pm.tourney_name, pm.year, pm.player_name,
         count(*) FILTER (WHERE pm.won) AS wins,
         count(*) FILTER (WHERE pm.won AND e.forecast_win_prob < 0.35) AS upset_wins,
         bool_or(pm.round = 'F' AND pm.won) AS champion,
         string_agg(CASE WHEN pm.won AND e.forecast_win_prob < 0.35
                         THEN pm.round || ' ' || pm.opponent_name || ' (' || round(100 * e.forecast_win_prob)::INT || '%)' END,
                    ', ' ORDER BY pm.round_order) AS upsets
  FROM player_matches pm
  JOIN elo_ratings e ON e.match_id = pm.match_id AND e.player_id = pm.player_id
  WHERE pm.tour = 'atp' AND pm.category IN ('grand_slam', 'masters') AND pm.outcome <> 'walkover'
  GROUP BY ALL)
SELECT * FROM runs WHERE upset_wins >= 3
ORDER BY upset_wins DESC, champion DESC, wins DESC LIMIT 20
```

**Upset rate by level and best-of,** against what the forecasts expected:

```sql
SELECT m.category, m.best_of, count(*) AS matches,
       round(100 * avg((w.forecast_win_prob < 0.5)::INT), 1) AS upsets_pct,
       round(100 * avg(least(w.forecast_win_prob, 1 - w.forecast_win_prob)), 1) AS expected_pct
FROM matches m
JOIN elo_ratings w ON w.match_id = m.match_id AND w.player_id = m.winner_id
JOIN elo_ratings l ON l.match_id = m.match_id AND l.player_id = m.loser_id
WHERE m.tour = 'atp' AND m.year BETWEEN 2000 AND 2025 AND m.outcome = 'completed'
  AND w.matches_played >= 20 AND l.matches_played >= 20
GROUP BY ALL HAVING count(*) >= 200 ORDER BY 1, 2
```

Best of 5 produces fewer upsets than best of 3 at the same rating gap. Show both
columns: a level with more upsets than expected is more open than ratings suggest.

## Writing it up

- For each upset give: date, event, round, surface, both ranks, the score, and the Elo
  chance. Add one line of context only if the data shows it, such as the favourite's
  next result or a retirement.
- For runs, list each upset win with its chance, and say whether the run ended in a
  title.
- Say which measure ranked the list, the years covered, and the 20-match floor.
- A chance of 2% means about one in fifty, not "impossible". Elo cannot see injury,
  illness, motivation or conditions on the day.
