# Open Tennis Data

A free kit for asking AI agents about professional tennis. It has three parts:

1. **Data.** One ATP and WTA dataset from 1968: players, events, matches, rankings and
   Elo ratings, with a table that measures how complete each column is.
2. **Tools.** An MCP server with twelve read-only tools that any MCP client can call.
3. **Skills.** Six playbooks that teach an agent how to answer tennis questions
   without misreading the data.

## Quick start

**Hosted.** Point any MCP client at `https://mcp.opentennisdata.com/mcp`. There is
nothing to install. It has all twelve tools, with tighter limits on `run_sql` than a server
on your own machine.

- **Claude Code**: `claude mcp add --transport http opentennisdata https://mcp.opentennisdata.com/mcp`
- **Claude Desktop and claude.ai**: Settings → Connectors → Add custom connector, then
  paste the URL.
- **ChatGPT**: add a custom connector with the URL.
- **Cursor**: in `~/.cursor/mcp.json` or the project's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "opentennisdata": {
      "url": "https://mcp.opentennisdata.com/mcp"
    }
  }
}
```

**On your own machine.** Needs Node 20 or later. Download the data and build the
database once:

```bash
npx -y opentennisdata sync
```

`sync` downloads the source CSVs (about 470 MB unpacked) and builds
`~/.opentennisdata/tennis.duckdb` (about 120 MB), which takes a few seconds once the
download is done. Its matches end with the 2026 French Open: [Later matches](#later-matches)
says how to add the rest of the season. `npx -y opentennisdata info` shows what was built and where the data
ends. Set `OPENTENNISDATA_HOME` to keep the data somewhere else.

Then connect a client. Each snippet starts the server over stdio, with all twelve tools.

**Claude Code**

```bash
claude mcp add opentennisdata -- npx -y opentennisdata
```

**Claude Desktop**: add to `claude_desktop_config.json`, then restart the app:

```json
{
  "mcpServers": {
    "opentennisdata": {
      "command": "npx",
      "args": ["-y", "opentennisdata"]
    }
  }
}
```

**Cursor**: the same `mcpServers` block, in `~/.cursor/mcp.json` or the project's
`.cursor/mcp.json`.

**ChatGPT** connects to remote MCP servers only, over HTTPS. To use your own copy, run
`npx -y opentennisdata serve --http` behind HTTPS (see
[Running a hosted server](#running-a-hosted-server)).

**From a checkout**, for development: `npm install`, `npm run build` and
`node dist/cli.js sync`, then use `node /path/to/opentennisdata/dist/cli.js` wherever
the snippets above say `npx -y opentennisdata`.

**Skills.** Each folder in [`skills/`](skills) is an Agent Skill: a `SKILL.md` plus
reference files. For Claude Code, copy the folders into `~/.claude/skills/` or the
project's `.claude/skills/`. In the Claude apps, zip a folder and add it as a custom
skill.

## Ask it

- *Federer at his best against Sinner at his best, on grass, best of five?* With
  `prime-versus-prime`, the answer is an estimate of about 77% for Federer
  (2006-07 against 2025-26), with each era's field, hold and break against the tour,
  and what Elo cannot see.
- *Scout Swiatek against Gauff on clay.* (`match-preview`)
- *Is Ruud a clay specialist, or just good?* (`surface-specialist-analysis`)
- *Biggest upsets in Wimbledon history by Elo?* (`elo-and-upset-finder`)
- *Is Djokovic clutch in tie-breaks, or just better than everyone?* With
  `pressure-profile`: he won 65.1% of them, and a player of his level wins about 61.6%.
  The gap is within luck.
- *Who has the longest winning streak on clay?* (`leaders`: Nadal, 81 matches)
- *Djokovic against Nadal by surface. How many of their matches went the distance?*
- *Who was WTA No. 1 on 1 January 1990, and for how long?*

## The tools

| Tool | What it answers |
|---|---|
| `search_players` | Find a player and their id (`atp:104925`). ATP and WTA ids overlap, so ids carry the tour. |
| `player_profile` | Career W-L by surface, level and year, titles, ranking peaks, Elo peaks and best 52 weeks |
| `head_to_head` | Every meeting, tallies by surface and level, finals, deciding sets, the current run of wins, Elo forecast per match |
| `player_matches` | A player's matches with filters (opponent, dates, surface, level, round, best-of, opponent rank), totals of W-L and deciding sets, each match's season, with stats on request |
| `surface_splits` | Each surface against the player's own baseline and against the tour average, career or last 52 weeks |
| `ranking_history` | A player's ranking over time, or the top N on a date |
| `tournament_draw` | One edition's draw by round, with the event's past champions; editions linked across renames |
| `elo` | Ratings on a date, peaks, best 52 weeks, Elo top N, and calibrated win chances between two players, Bo3 and Bo5 |
| `leaders` | Ranked lists for one tour: titles, wins, win rate, winning streaks, aces, tie-breaks, holds, breaks and more, by surface, level, event, years or opponent rank, with a minimum sample for every percentage |
| `pressure` | Tie-breaks, deciding sets, comebacks, finals and break points against what the player's own level explains, with the margin luck allows; for one player, or a tour's furthest from expectation |
| `data_coverage` | Where the data ends, which columns are filled for which years, the schema and code tables |
| `run_sql` | Read-only SQL (one SELECT) on the DuckDB file, with row, size, memory and time limits: 500 rows and 5 seconds on the hosted server, 1,000 rows and 10 seconds on your own machine |

Every result carries `coverage_notes` when the answer rests on thin data (missing
statistics, small samples, sparse ranking years) and the credit line for the data.

## The skills

| Skill | What it teaches |
|---|---|
| [`data-integrity-guardrails`](skills/data-integrity-guardrails/SKILL.md) | Empty is not zero, walkovers are not matches, retirements counted consistently, small samples, dates, separate tours, and saying so when the data cannot answer; written from the measured coverage table |
| [`match-preview`](skills/match-preview/SKILL.md) | A pre-match brief: form, surface splits career and last 52 weeks, serve and return, break points, head to head, Elo forecast |
| [`surface-specialist-analysis`](skills/surface-specialist-analysis/SKILL.md) | Specialists measured against their own baseline and the tour, not by raw win rate |
| [`elo-and-upset-finder`](skills/elo-and-upset-finder/SKILL.md) | Upsets by Elo forecast and by rank gap, giant-killing runs, splits by level and best-of |
| [`pressure-profile`](skills/pressure-profile/SKILL.md) | Whether a player is better in tight moments than their own level explains, by more than luck, and how to say so when they are not |
| [`prime-versus-prime`](skills/prime-versus-prime/SKILL.md) | Two players at their peaks, within one tour: Elo windows, dominance over each era, win chance by surface |

## The data

| Table | Rows | What it holds |
|---|---|---|
| `players` | 137k | Name, country, birth date, hand, height, career summary (15k have tour-level matches) |
| `tournaments` | 19k | Editions with level, surface, draw size and a stable `event_id` across years and renames |
| `matches` | 361k | Tour-level singles main draws since 1968: parsed score, sets, best-of, outcome (completed, retirement, walkover, default), serve and return counts where recorded |
| `player_matches` | view | Every match from each player's side |
| `rankings` | 5.6M | Weekly ATP lists from 1973, WTA from 1984; gaps kept as gaps |
| `elo_ratings` | 713k | Overall and surface Elo per player per match, with a calibrated pre-match forecast ([method](docs/elo.md)) |
| `elo_calibration` | 6 | The fitted forecast factors per tour and best-of |
| `coverage` | 27k | The share of each column that is filled, by tour, year and level |

How complete it is, measured: [coverage.md](skills/data-integrity-guardrails/references/coverage.md).
Where it differs from official records: [known-differences.md](skills/data-integrity-guardrails/references/known-differences.md).

Version 1 holds tour-level singles main draws only. `sync --scope all` adds
Challengers, ITF and amateur-era matches, which are less tested.

**How current it is.** Jeff Sackmann's `tennis_atp` and `tennis_wta` repositories have
been unreachable since about September 2026. The default source is a
[public archive](https://github.com/Aneeshers/tennis-sackmann-archive) of them taken in
June 2026, so the data ends at the 2026 French Open (matches dated 2026-05-25, rankings
2026-06-08). `sync --source` accepts any URL, folder or tarball in
the same layout.

**Releases.** `node dist/cli.js release --out <dir> --previous <old manifest.json>`
writes one Parquet file per table, the DuckDB file and a `manifest.json` with row counts,
the build date and the upstream version. Releases are dated (`2026.12.20`). A build
fails if keys are not unique or a match points to an unknown player or event. A release
fails if a table lost rows, unless `--allow-shrink` is given, and always if the database
holds TennisMyLife data, which may not be redistributed: the releases have Tennis Abstract
data only.

The **Data refresh** workflow (`.github/workflows/refresh.yml`) syncs, builds, runs the
full test suite against the new database and publishes a GitHub release only when
something changed since the last one: the source files (the manifest's
`inputs_sha256`) or the code that builds the tables. It runs by hand for now; its
weekly schedule is written in and commented out. While the source stays frozen, a
weekly run would find nothing new.

### Later matches

The hosted server also has the matches from June to November 2026. They come from
[TennisMyLife](https://stats.tennismylife.org), whose author allows this project to use
them there. The files may not be passed on, so they are not in this repository, its
releases or the npm package, and `sync` does not download them. For your own copy, add
them yourself, or use files of your own.

**TennisMyLife's files**

1. Download `2026.csv` (ATP) and `2026_wta.csv` (WTA) from TennisMyLife's
   [match database](https://stats.tennismylife.org/tennis-match-database) into a folder.
   Read the usage terms on that page: personal, educational and non-commercial research
   use only.
2. Build with that folder:

```bash
npx -y opentennisdata sync --tennismylife ./tennismylife
```

This adds the events that start after the archive ends (about 2,700 matches) and serve
statistics the archive lacks for early 2026. It never changes a value the archive has. The
`source` and `stats_source` columns say which rows are TennisMyLife's, and the tools'
results then credit it too. Weekly rankings still end on 2026-06-08.

Later syncs keep the files. Give the folder again to replace them with newer ones, or
`--no-tennismylife` to leave them out. Do not pass on the files, or a database built with
them.

**Files of your own**

`sync --source <folder>` builds from any folder, URL or tarball in the layout of Jeff
Sackmann's repositories: `atp_players.csv`, `atp_matches_2026.csv`,
`atp_rankings_current.csv`, and the same for `wta`. It is used instead of the default
source, so it must hold every season you want, and its matches must use the player ids in
its player files.

## Running a hosted server

`node dist/cli.js serve --http --port 3030 --host 0.0.0.0` serves stateless
Streamable HTTP at `/mcp` and a health check at `/health`.

| Variable | Default | Meaning |
|---|---|---|
| `OPENTENNISDATA_RATE_LIMIT` | 60 | Requests per minute per caller |
| `OPENTENNISDATA_TRUST_PROXY` | off | `1` behind one load balancer: the caller is the last `X-Forwarded-For` entry, the one it adds |
| `OPENTENNISDATA_HOSTED_SQL` | on | `off` removes `run_sql`, and the server's instructions then say it has none |
| `OPENTENNISDATA_SQL_ROWS` | 500 | Row cap for `run_sql` |
| `OPENTENNISDATA_SQL_TIMEOUT_MS` | 5000 | Time limit for `run_sql` |
| `OPENTENNISDATA_SQL_RATE_LIMIT` | 10 | `run_sql` queries per minute per caller, on top of the general limit |
| `OPENTENNISDATA_SQL_QUEUE` | 4 | Most `run_sql` queries running or waiting at once; more are refused as busy |
| `OPENTENNISDATA_SQL_MEMORY` | 448MB | Memory limit of the process `run_sql` runs in (2GB on the local server) |
| `OPENTENNISDATA_DB_MEMORY` | 1GB | The database's memory cap for the other tools; keep it below the machine's memory (512MB on a 1 GB server) |
| `OPENTENNISDATA_DB_THREADS` | one per processor | Threads per database. `1` is faster on a server with less than one processor |

The database opens read-only, with external file and network access off, community
extensions off, a memory cap and the configuration locked. `run_sql` accepts one
SELECT statement and runs it in a process of its own, one query at a time. A query that
goes over the time or memory limit ends with that process, and an answer stops at 1 MB,
so a slow, heavy or hostile query cannot block the other tools or take the server down,
though it can slow them while it runs. `node scripts/load-check.mjs <url>` checks a
running server: it times `head_to_head` alone and while heavy `run_sql` queries run.

The other tools keep recent results in memory (up to about 16 MB), as the data never
changes while the database is open.

The hosted server at `mcp.opentennisdata.com` runs with these defaults and the settings
for half a processor and 1 GB of memory behind a load balancer.

The [`Dockerfile`](Dockerfile) builds an image with the database baked in, serving on
port 8080 as a non-root user, with a health check:

```bash
docker build -t opentennisdata .
```

That downloads the source and builds the database inside the image. To use a database
you already built, point the `data` stage at a folder holding `tennis.duckdb` (such as
the output of `release --out release`):

```bash
docker build -t opentennisdata --build-context data=./release .
```

The image holds CC BY-NC-SA data, so whoever runs it keeps the credit and the license,
and may not run it commercially.

## The question set

[`eval/questions.mjs`](eval/questions.mjs) holds 44 questions with answers checked
against the database: 21 facts, 10 traps (statistics that were never recorded,
cross-tour comparisons, list counts against official week counts) and 13 analyses
that the skills cover. [`eval/run.mjs`](eval/run.mjs) asks each question twice on the
Claude API, once with the tools alone and once with the tools and the skills, and
grades each answer by pattern checks and, for traps and analyses, a grader model
against a rubric.

```bash
node eval/run.mjs --check
```

checks the question set without calling the API (each reference answer must pass its
own checks; `npm test` runs this too). `--dry-run` shows what each condition sends.
`npm test` also drives the whole runner against a local stand-in for the API: the tool
loop, skill loading, grading, the budget cap and the cost projection.

The runs below call the Claude API and are billed to your Anthropic account: sign in
with `ant auth login` or set `ANTHROPIC_API_KEY`.

```bash
npm run eval:trial
```

asks six questions (two facts, two traps, two analyses) in both conditions, stops
starting calls at an estimated $5, and projects the cost of the full set. The first
trial, in December 2026 on Claude Opus 5.5 at high effort, cost $0.89 for the 12
answers plus under $0.10 for grading, and projected about $6.40 for the full set. The
full run cost $6.84 for the 82 answers, about $0.50 for a grading pass and $1.53 for
one with three votes. Asking the 10 traps again in both conditions, with three votes,
cost $1.75, the second full run with three votes $8.26 ($6.73 of it answers), and
asking its two missed questions again in both conditions $0.86, Swiatek–Gauff once
more with tools alone $0.20, and Swiatek–Gauff in both conditions after the last fix
$0.55.

```bash
npm run eval
```

runs all 88 answers and writes `eval/results/<time>/summary.md`. `--budget` caps the
estimated spend, grading included (default $25; `0` for no cap). `--only F01,G02`,
`--conditions tools` and `--model` narrow a run; `--grade <results.jsonl>` re-grades
saved answers. A sign-in or request error stops the run at the first failure.
`--votes 3` grades each rubric answer three times and takes the majority, which
steadies borderline verdicts for about three times the grading cost.

**Scores** (21 December 2026; Claude Opus 5.5 at high effort, answering and grading,
three grader votes per answer):

| | Tools alone | Tools and skills |
|---|---:|---:|
| Facts (20) | 20/20 | 20/20 |
| Traps (10) | 10/10 | 10/10 |
| Analysis (11) | 9/11 | 10/11 |
| All (41) | 39/41 (95%) | 40/41 (98%) |
| Tool calls per question | 1.7 | 3.5 |
| Cost of the answers | $2.81 | $3.92 |

These scores are for the local server, with `run_sql`: 10 of the 41 answers in each
condition used it. The hosted server, with its tighter limits, has not been measured.

The skills matter most on analysis. In the first full run, on 20 December, answers with
tools alone missed three analyses the skills caught: that Federer and Sinner never met,
Swiatek's and Gauff's career clay records next to their recent ones, and a small-sample
warning on grass records.

That run also missed one trap in each condition. Asked who wins between Serena Williams
and Novak Djokovic at their best, both answers rightly refused to compare ATP and WTA
Elo, then added a verdict from general knowledge. That settled a rule: when the data
cannot answer, the answer says so, says why and offers what the data can compute. It
does not fill the gap with general knowledge or a guess, labelled or not. The
guardrails skill (rule 9), prime-versus-prime, the server's instructions and notes, and
the grader all say this. In the run above every trap passed in both conditions: both
Serena-Djokovic answers declined to name a winner, and on Djokovic's weeks at No. 1 the
answers either said the data cannot give the official total or named the source of the
428 weeks they quoted.

The run above missed three answers, all real errors:

- **Scouting Swiatek against Gauff on clay, both conditions.** With skills, the answer
  counted their 2026 clay records by hand from a paged list of matches and got 12–4 and
  11–4; the data has 9–4 and 10–4, and the wrong figures no longer added up to the
  answer's own 52-week records. With tools alone, the answer said Gauff's 2025 Madrid
  win started her run of four wins over Swiatek; the run began in Riyadh in November
  2024.
- **Federer against Sinner at their best, tools alone.** It left out that they never
  met, as in the first run.

Since then the guardrails and match-preview skills, and the server's instructions, say
to take a record from a tool's totals or a SQL count rather than counting rows, and to
check that parts add up and that a run is in date order. The `elo` tool now says
whether the two players it compares ever met. Asked again in both conditions after
these changes (21 December, three votes), three of the four answers passed:

- **Federer against Sinner** passed in both conditions, and both answers said they
  never met.
- **Swiatek against Gauff, with skills,** passed with every record right: 9–4 and 10–4
  on clay in 2026, 14–5 and 17–4 over 52 weeks, 109–19 and 77–26 in their careers.
- **Swiatek against Gauff, tools alone,** failed again (one grader vote in three passed
  it): it left out their career clay records. Its 52-week and 2026 records were right,
  but it counted Gauff's deciding sets by hand and said 7 of 14; the data has 8. The
  grader did not catch that.

Both Swiatek–Gauff answers still call the United Cup final dated 27 December 2024 a
2024 match; it was played in January 2025. Since then `player_matches` totals deciding
sets for the whole filtered set, and every match carries its season, with a note when
that differs from the start date's year. Asked once more with tools alone, the answer
quoted deciding sets from those totals (2–3 and 6–4 on clay over 52 weeks, both right)
and named the United Cup meetings by season, but called the 2026 semi-final a final. It
failed again for leaving out career clay records (one grader vote in three passed it):
the scouting checklist that asks for them lives in the match-preview skill, so this is
the gap the skills close rather than a tool error. Since then `head_to_head` states the
current run of wins, oldest first, with each meeting named by season and round, and the
question's reference answer lists those meetings and the clay records, so the grader
can catch a wrong round or year. Asked again in both conditions after that change (21
December, three votes), the skills answer passed and the tools-alone answer failed for
the same reason as before, the missing career clay records (no grader vote passed it).
Both answers named every meeting by its right season and round; the skills answer listed
Gauff's run of four in date order, all in straight sets, as the data has it. Checked
against the data, the figures in both answers were right but for one slip the grader
missed: the skills answer said Swiatek retired against Ann Li in Madrid 2026 in the
second round, her first match, but that was her second match, in the round of 32, after
a win over Daria Snigur.

All of these runs used the first 41 questions and the ten tools of that time. The
`leaders` and `pressure` tools, the `pressure-profile` skill and their three questions
came later and have not been scored yet.

Read these as a first measure, not a benchmark: 41 questions written for this project,
one run of each answer, and the same model answering and grading. Reading every
failure of the first run found 12 wrong verdicts among its 17 failures: text patterns
that missed correct wording (8), reference answers the data proved wrong (3), and a
grader that judged dates from memory (1). The two later runs found six more patterns
that missed correct wording. All are fixed, and each fix was checked against the saved
answers of every run. In the run above, every grader verdict was unanimous but one
(Ruud as a clay specialist, tools alone, passed 2 to 1).

## The landing page

[`site/`](site) is the static page for opentennisdata.com: what the kit is, the client
set-up, the tools, skills and data, the eval scores, the credit and the license, with
the sponsor line in the footer. It has light and dark themes and a theme switch. It
makes no third-party requests (IBM Plex Sans and IBM Plex Mono are self-hosted, SIL
OFL 1.1). It is live at https://opentennisdata.com, and its set-up snippets use the npm package
and the hosted server. [`llms.txt`](site/llms.txt) sums the project up for AI agents.

## Development

```bash
npm test
```

The tests build the code, run unit tests, then check the tools against known
records: Federer 1251–275 with 103 titles, Djokovic–Nadal 31–29, Serena Williams 73
titles, events linked across renames, `run_sql` refusing writes, files and URLs. They
also check that forecasts are calibrated, and that the pressure yardstick is fair: across
a whole tour the results centre on zero. The data tests are skipped when no database
is present. `test/sql-process.test.mjs` attacks `run_sql` on a small made-up database;
CI runs it again in a container with 1 GB of memory.

```
src/
  build.ts     CSV → DuckDB pipeline, integrity checks, release export
  events.ts    links tournament editions into events across years and renames
  elo.ts       Elo ratings and forecast calibration
  tennis.ts    queries behind the tools
  leaders.ts   ranked lists across a tour
  pressure.ts  tight situations against a player's own level, and against luck
  server.ts    the MCP server and its twelve tools
  db.ts        the read-only database
  sql.ts, sql-worker.ts  run_sql's own process and its limits
  stdio.ts, http.ts, cli.ts
skills/        the six Agent Skills
test/          node:test suites
eval/          the question set and its runner
scripts/       load-check.mjs: a running server under run_sql load
site/          the landing page
```

## Credits and licenses

**Data:** [Jeff Sackmann](https://github.com/JeffSackmann) /
[Tennis Abstract](https://www.tennisabstract.com/), from his `tennis_atp` and
`tennis_wta` repositories, licensed
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). The data files
and the derived tables keep that license: credit required, non-commercial use only,
share alike.

On the hosted server, matches after June 2026 by
[TennisMyLife](https://stats.tennismylife.org), used with permission. They are not in this
repository or its releases. See [DATA_LICENSE.md](DATA_LICENSE.md).

**Code, skills and docs:** [Apache License 2.0](LICENSE); see also [NOTICE](NOTICE).
The Apache license does not cover the data. The figures the guardrails skill quotes
from the data (`skills/data-integrity-guardrails/references/`) are CC BY-NC-SA 4.0,
like the data.

Open Tennis Data is supported by [Smashpoint.pro](https://smashpoint.pro). It is an
independent project: nothing flows from it into the Smashpoint.pro product, and the tools'
answers carry no sponsor content.
