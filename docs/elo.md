# Elo in Open Tennis Data

Open Tennis Data computes its own Elo ratings from the match table on every build. The
method follows the one Jeff Sackmann (Tennis Abstract) and FiveThirtyEight published for
tennis. The numbers come from this project's code and data, so they will not match
theirs exactly: they also rate Challenger and qualifying matches, and version 1 does not.

## Ratings

- Everyone starts at 1500.
- Expected result: `E = 1 / (1 + 10^((opponent − player) / 400))`.
- Update: `rating += K × (result − E)`, with `K = 250 / (matches_played + 5)^0.4`. New
  players move fast and veterans slowly. K is × 1.1 at Grand Slams.
- There is a separate rating for each surface (hard, clay, grass, carpet), with its own
  match count, updated only by matches on that surface.
- Walkovers are skipped. Retirements and defaults count as played. Next Gen Finals
  (different scoring) are skipped.
- There is no decay for inactivity. Ratings change only through matches.
- ATP and WTA ratings are separate scales and cannot be compared with each other.

`elo_ratings` has one row per player per match: the ratings before and after, the raw
expectation (`win_prob`, `surface_win_prob`) and the calibrated forecast
(`forecast_win_prob`).

## Forecasts are calibrated

Raw Elo expectations turn out to be too sure of the favourite in best-of-3 matches.
In best of 5 they are about right. So every build fits a factor `k` on the rating gap:

```
forecast = 1 / (1 + 10^(−k × gap / 400))
```

`k` is fitted by log loss on completed matches between established players (20 or more
rated matches each), for each tour and best-of. Team events are left out. It is fitted
on two gaps:

- **blend**: half the overall gap plus half the surface gap. Surface forecasts use it.
- **overall**: the overall gap alone.

Fitted on the June 2026 data:

| Tour | Best of | Basis | k | Matches | Log loss | Uncalibrated |
|---|---|---|---|---|---|---|
| ATP | 3 | blend | 0.80 | 115,964 | 0.6031 | 0.6072 |
| ATP | 3 | overall | 0.77 | 115,964 | 0.6072 | 0.6129 |
| ATP | 5 | blend | 1.05 | 25,043 | 0.5352 | 0.5354 |
| ATP | 5 | overall | 0.97 | 25,043 | 0.5462 | 0.5463 |
| WTA | 3 | blend | 0.89 | 107,522 | 0.5648 | 0.5661 |
| WTA | 3 | overall | 0.85 | 107,522 | 0.5655 | 0.5681 |

With calibration, expected and actual upset rates agree. For ATP best of 3: 33.0%
expected, 33.0% happened (raw Elo expected 29.8%). For ATP best of 5: 27.3% against
27.6%. For WTA: 29.8% against 30.0%. The blend beats the overall gap alone in every
split, which is why surface forecasts use it.

The WTA has too few best-of-5 matches to fit. For a best-of-5 WTA what-if, the `elo`
tool turns the best-of-3 forecast into best of 5 through the per-set chance:
`p3 = s²(3 − 2s)` solved for the set chance `s`, then `p5 = s³(10 − 15s + 6s²)`.

## Peaks and best 52 weeks

- **Peak**: the highest rating after any match.
- **Best 52 weeks**: the highest average rating over a 52-week window. It needs at least
  20 matches overall, and 8 on a surface. This is the "prime" the `prime-versus-prime`
  skill uses. It rewards sustained level over a single spike.
- Surface ratings build slowly where a player has few matches a year, grass above all.
  A best grass stretch can come after the player's real grass peak. Forecasts soften
  this by blending with the overall rating.

## What Elo cannot see

Elo measures results against the players of the day. It has no view of equipment,
court speed, conditions, injuries, or the depth of a field. Cross-era comparisons
("prime vs prime") are estimates of relative dominance, not measurements.
