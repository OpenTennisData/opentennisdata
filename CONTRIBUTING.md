# Contributing to Open Tennis Data

Thank you for helping. You don't need to write code: tennis knowledge is just as useful here.

## Ways to help

| You want to | Do this |
|---|---|
| Report a wrong or odd answer | [Open a "Wrong answer" issue](https://github.com/OpenTennisData/opentennisdata/issues/new?template=1-wrong-answer.yml) |
| Report something that doesn't work | [Open a "Something is broken" issue](https://github.com/OpenTennisData/opentennisdata/issues/new?template=2-bug.yml) |
| Suggest a question the tools should answer | [Open an "Idea" issue](https://github.com/OpenTennisData/opentennisdata/issues/new?template=3-idea.yml) |
| Point us to a data source | [Open a "Data source" issue](https://github.com/OpenTennisData/opentennisdata/issues/new?template=4-data-source.yml) |
| Improve the code, a skill or the docs | Send a pull request (see [below](#changing-the-code)) |
| Report a security problem | Write to the address on the [help page](https://opentennisdata.com/help#support), not in a public issue |

**What we need most: weekly ATP and WTA rankings after 8 June 2026.** Ours stop there. If you
know a source that allows this use, please tell us.

**Charting matches helps too.** The `playing_style` tool rests on the volunteers of Tennis
Abstract's [Match Charting Project](https://github.com/JeffSackmann/tennis_MatchChartingProject).
Every match charted there is one more this tool could use.

## Reporting a wrong answer

An AI app can misread a correct result, so two things can be wrong: the data, or what the app made
of it. This helps us tell which:

- the question you asked, and the answer you got;
- what you think is right, and where that comes from: the ATP, the WTA, a tournament's site or a
  newspaper. Another AI's answer is not a source;
- the tool's own result, if your app lets you open it.

Look at the [known differences](skills/data-integrity-guardrails/references/known-differences.md)
first. Some totals differ from the official ones for a reason. If a source has a result wrong, we
don't change its value: we add the difference to that list.

## Rules for data

These are firm, because the data belongs to the people who collected it.

- **No data files in issues, pull requests or the repository.** That covers CSV files, databases and
  long tables copied from a source. A few rows that show a problem are fine.
- **No code that downloads tennis data.** People get the files themselves and point `sync` at them.
- **A new source needs an open license or its owner's written permission** that covers this project.
  Being online is not permission.
- **Completed results only.** No live scores, and nothing from betting or live-data feeds.
- **Always credit the source.** Every tool result ends with a credit line. Keep it.

## What doesn't fit

Live scores, betting odds or tips, paid features, user tracking and a data download are out, however
well they are built.

## Changing the code

For anything bigger than a small fix, open an issue first, so you don't build something we can't take.

You need Node 20 or later and Git. Fork the repository, then:

```bash
git clone https://github.com/YOUR-NAME/opentennisdata.git
cd opentennisdata
npm install
npm test
```

You need no tennis data for this: the tests that do are skipped. If you have
[built a database](README.md#run-your-own-copy), they run too. If you haven't, say so in the pull
request and we will run them.

To try your change in Claude Code, connect it to your copy (this needs a database):

```bash
claude mcp add opentennisdata-dev -- node "$PWD/dist/cli.js"
```

The [README](README.md#development) lists what each source file does.

### What a change should keep

- **Say so when the data can't answer.** Never fill a gap with a guess or general knowledge. A missing
  statistic is missing, not zero.
- **Show what a number rests on.** Thin data needs a coverage note, and a percentage in a ranked list
  needs a minimum sample.
- **Men and women are rated on separate scales.** No tool compares a man with a woman.
- **Tools only read.** No tool changes data, and none logs who asks what.

### If you change

- **a tool:** add a test in `test/`. If it answers a new kind of question, add one to
  `eval/questions.mjs` with an answer you checked, then run `node eval/run.mjs --check`. That check is
  free. The full `npm run eval` calls the Claude API and costs money: you never need to run it.
- **a skill:** edit it in `skills/`, then run `node scripts/plugin.mjs`. It refreshes the copy in
  `plugin/`, and a test checks that the two match.
- **a number in the docs:** say in the pull request how you got it, with the query if you used one.

### Sending it

Keep a pull request to one change, and say what was wrong or missing before it. The tests run on
GitHub by themselves. A merged change reaches the hosted server with its next update.

## Being good company

Be kind, and assume the other person means well. Disagree about tennis as much as you like, but not
about people. We remove abuse, spam and advertising.

## License

By contributing, you agree that your work is licensed under the [Apache License 2.0](LICENSE), like
the rest of the code, skills and docs. The data has [its own licenses](DATA_LICENSE.md).
