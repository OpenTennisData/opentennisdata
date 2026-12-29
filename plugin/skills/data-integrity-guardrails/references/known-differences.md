# Where the data differs from official records

Checked against official ATP and WTA figures for the June 2026 snapshot of
Jeff Sackmann's tennis_atp and tennis_wta. Matches agree for the modern era.
Older totals can be off by one or two where the source's event list differs.

Figures from Jeff Sackmann / Tennis Abstract data, CC BY-NC-SA 4.0.

| Record | Open Tennis Data | Official | Why |
|---|---|---|---|
| Federer tour-level W-L, titles | 1251–275, 103 | 1251–275, 103 | agrees |
| Djokovic titles, Slams | 101, 24 | 101, 24 | agrees (ATP Finals 2014 won by walkover counts) |
| Nadal titles | 92 | 92 | agrees |
| Murray titles | 46 | 46 | agrees |
| Serena Williams titles, Slams | 73, 23 | 73, 23 | agrees |
| Djokovic–Nadal head to head | 31–29 | 31–29 | agrees |
| Federer–Nadal head to head | 16–24 | 16–24 | agrees |
| Lendl titles | 95 | 94 | an event the ATP does not count |
| Graf titles | 108 | 107 | an event the WTA does not count |
| Navratilova titles | 169 | 167 | the source's event list differs |
| Evert titles | 147 | 157 | the source's event list differs |
| Isner career aces | 14,663 | 14,470 | the matches counted differ: 365 of these aces came in team events |
| Longest winning streaks, women | Navratilova 74, Graf 66 | 74, 66 | agrees |
| Longest winning streak, men | Borg 49 (1978), Borg 48, Vilas 46 | sources differ: Borg 49 or Vilas 46 | team events count here, and Borg gave walkovers during his run, which do not end a run here |
| Weeks at No. 1 (Djokovic, Federer, Borg) | 377, 307, 94 ranking lists | 428, 310, 109 weeks | the source skips some weekly lists; see rule 8 |

## How the source files some events

- **Year-end finals.** The ATP Masters (1970–89) and the 2023 ATP Finals, and the WTA
  championships up to 1999, carry ordinary level codes in the source. Open Tennis Data
  files them under `tour_finals`, as titles at the finals.
- **Olympics.** The ATP files Olympic singles as ordinary tour events until 2021. Open
  Tennis Data files them as `olympics`. Gold medals count as titles, as the ATP counts
  them (Murray 2, Nadal 1, Djokovic 1).
- **WTA levels before 2000** are mostly the generic `W`, so a 1990s Tier I event shows
  as `tour`, not `masters`. Compare WTA "1000-level" records from 2000 on only.
- **Team events** (Davis Cup, BJK Cup, ATP Cup, United Cup, Laver Cup) count in W-L and
  Elo but never as titles.
- **Events across years.** `event_id` links the editions of one event through code
  changes and renames: Indian Wells from Tucson 1974, Miami from Delray Beach 1985,
  the ATP and WTA Finals under all their names. Two events that share a city name stay
  apart when they ran in the same season.
- **A handful of source rows** with the same player on both sides were dropped.

## Serve statistics left out

The source has serve statistics for 104 matches that the score rules out (54 ATP, 50 WTA,
1991 to 2026), mostly because they stop after the first games: 14 points for a 6-4 7-6(4)
win (Muchova–Cirstea, Dubai 2023), 58 for a three-set final (Kuerten–Safin, Indianapolis
2000). A game takes at least four points and a tiebreak seven. These matches count as having
no statistics, and their ids are in the `statistics_left_out` entry of `dataset_info`. The
results themselves are kept.

## Charted matches (playing_style)

From Tennis Abstract's Match Charting Project: 7,041 ATP and 3,969 WTA matches, 1969 to
November 2026. A local copy has them only if its owner added the files.

- **Volunteers choose the matches.** Since 2010, a quarter of a man's charted matches (a
  third of a woman's) are at Grand Slams, against a sixth of the others, and the typical
  opponent is ranked 23rd (31st) instead of 59th.
- **Few before 2010.** Under 3% of matches in any earlier decade, 7% of ATP and 4% of WTA
  matches in the 2010s, and 18% and 14% since 2020.
- **Charts left out:** 907 of matches that are not in this data (Challengers, ITF, juniors,
  exhibitions), 488 that miss part of the match or cannot be checked against its score, and
  3 second charts of one match.
- **Judgement.** Winners and unforced errors are the charter's call. Two charters differ by
  about 1.5 per 100 points.

## Matches from TennisMyLife (June 2026 on)

The hosted server has them; a local copy does only if its owner added the files.
`source` says `tennismylife` on these rows; `stats_source` says it where only the serve
numbers are theirs. Checked against 2,650 matches both sources have: 10 scores differ or
lack tiebreak points, and there the Tennis Abstract score is kept.

- **WTA ranks** can be from a week or two before or after the event. Wimbledon 2026 has
  none: the source's ranks there already counted the results of Wimbledon.
- **Service games** in 26 matches, mostly the BJK Cup play-offs of November 2026, did not
  add up to the score. They are left empty, so hold and break rates skip those matches.
- **Match length** is missing for WTA Wimbledon 2026.
- **Queen's Club 2026 (WTA)** lacks one first-round match.
- **Three WTA scores** cannot be complete: Pridankina–Badosa 7-5 0-0 (Hong Kong),
  Zakharova–Stefanini 6-2 5-2 (Chennai) and Klimovicova–Hennemann 6-4 6-3 4-6 (BJK Cup).
- **New players** have ids such as `atp:tml-m0x5`, and no birth date.
