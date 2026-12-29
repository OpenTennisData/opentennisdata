# Data license

Open Tennis Data has two sources, with different terms. It passes on the files of neither:
this repository and the npm package hold no data files, and nothing in them downloads any.
The hosted server (mcp.opentennisdata.com) answers questions from the data.

## Tennis Abstract

The match, player and ranking data up to June 2026 come from the `tennis_atp` and
`tennis_wta` repositories of [Jeff Sackmann](https://github.com/JeffSackmann) /
[Tennis Abstract](https://www.tennisabstract.com/). They are licensed under the
[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](https://creativecommons.org/licenses/by-nc-sa/4.0/)
(CC BY-NC-SA 4.0).

A database built from them carries the same license, and so do the tables derived from the
source: `elo_ratings`, `elo_calibration`, `coverage`, and the event links in `tournaments`.

The `charted_matches` table comes from Tennis Abstract's
[Match Charting Project](https://github.com/JeffSackmann/tennis_MatchChartingProject), under the
same license. Its volunteers watched and charted every one of those matches: credit the project
when you use the table or the `playing_style` tool.

To build your own copy, get the files yourself and pass their folder to
`opentennisdata sync --source <folder>`, and the charting files with `--charting <folder>`.

## TennisMyLife

The hosted server also has later matches, and serve statistics
Tennis Abstract lacks for early 2026, from [TennisMyLife](https://stats.tennismylife.org).
Its author allows this project to use them if TennisMyLife is credited and its CSV files
are not redistributed. That is a permission for Open Tennis Data, not an open license, and
it does not pass on to you:

- You can download the files yourself from
  [TennisMyLife](https://stats.tennismylife.org/tennis-match-database) and add them to your
  own copy with the `--tennismylife <folder>` option of `sync`. Your use of them comes under
  the terms on that page: personal, educational and non-commercial research use only, and
  no redistribution of the files.
- In a database built with them, `source` or `stats_source` says `tennismylife` on their
  rows. Keep that database to yourself, credit TennisMyLife when you use it, and ask
  TennisMyLife before any other use, commercial use above all.

## What the Tennis Abstract license means for you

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
- leaves out the serve statistics of about 100 matches where they are impossible for the
  score, such as 14 points for a 6-4 7-6 win (the ids are in `dataset_info`);
- ties charted matches to the match data, and leaves out charts that miss part of a match;
- adds TennisMyLife's matches and statistics, on the hosted server and where a user added
  them, without changing a value Tennis Abstract has;
- adds Elo ratings, calibrated forecasts and a coverage table, all computed from the
  source data.

## Code

This file covers the data only. The code, the skills and the documentation are licensed
under the Apache License 2.0 (see `LICENSE` and `NOTICE`). That license grants no rights
in the data.

The source repositories have been unreachable since about September 2026. The hosted
server's copy comes from an
[archive of them](https://github.com/Aneeshers/tennis-sackmann-archive) made by someone else
in June 2026.
