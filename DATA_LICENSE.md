# Data license

The match, player and ranking data in Open Tennis Data come from the `tennis_atp` and
`tennis_wta` repositories of [Jeff Sackmann](https://github.com/JeffSackmann) /
[Tennis Abstract](https://www.tennisabstract.com/). They are licensed under the
[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-nc-sa/4.0/)
(CC BY-NC-SA 4.0).

Open Tennis Data's data files carry the same license. That covers every table in
`tennis.duckdb` and every Parquet file in a release, including the tables derived from
the source: `elo_ratings`, `elo_calibration`, `coverage`, and the event links in
`tournaments`.

## What that means for you

- **Credit.** Anything that uses or shows the data must say where it came from, for
  example: *"Data: Jeff Sackmann / Tennis Abstract, CC BY-NC-SA 4.0, via Open Tennis
  Data."* The MCP tools end every result with a short credit that links to
  [the full one](https://opentennisdata.com/#license).
- **Non-commercial.** You may not use the data primarily for commercial advantage or
  money. For commercial use, ask the rights holder.
- **Share alike.** If you publish an adaptation of the data, it must carry the same
  license.

## What Open Tennis Data changed

Under the license, changes must be indicated. Compared with the source CSVs, Open Tennis
Data:

- combines the ATP and WTA files into one set of tables, with ids prefixed by tour
  (`atp:104925`), since the two tours' ids overlap;
- parses scores into sets, best-of and outcome (completed, retirement, walkover,
  default), and adds flags for which statistics are present;
- reclassifies some events: year-end finals filed under ordinary level codes, and
  Olympic events the ATP filed as tour events until 2021;
- links tournament editions into events across years, code changes and renames;
- drops a handful of rows with the same player on both sides;
- adds Elo ratings, calibrated forecasts and a coverage table, all computed from the
  source data.

## Code

This file covers the data only. The code, the skills and the documentation are licensed
under the Apache License 2.0 (see `LICENSE` and `NOTICE`). That license grants no rights
in the data.

The source repositories have been unreachable since about September 2026. The default
download is a [public archive](https://github.com/Aneeshers/tennis-sackmann-archive) of
them from June 2026.
