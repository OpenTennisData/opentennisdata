---
name: pressure-profile
description: Judge whether an ATP or WTA player is better (or worse) in tight moments than their own level explains, with the Open Tennis Data MCP server. Covers tie-breaks, deciding sets, comebacks, protecting a lead, finals and break points, each against what was to be expected and against luck. Use for "is X clutch?", "who is the best in tie-breaks?", "does X choke in finals?", "who comes back most often?" and similar.
license: Apache-2.0
---

# Pressure profile

A 65% tie-break record sounds like nerve. For a player who wins 83% of their matches it
is about what their level gives. A pressure player does better in tight moments than
**their own level** explains, by **more than luck** can explain. Most famous reputations
do not pass both tests, and saying so is the point of this playbook. Follow
[data-integrity-guardrails](../data-integrity-guardrails/SKILL.md) throughout.

If the server does not list `pressure`, give the raw records (`head_to_head` and
`player_matches` total deciding sets) and say that they cannot be judged against
expectation there.

## One player

1. Call `pressure` with the player. Read the level line first: everything below it is
   read against that level, not against an average player.
2. For each situation, take four figures together: the record, the expected share, the
   difference and the luck margin. Never quote the record alone.
3. Go by the `verdict`:
   - `within_luck`: say the record is what a player of this level should have. This is
     the usual answer, and it is a finding, not a gap in the data.
   - `above` or `below`: the gap is larger than luck usually makes. Say by how much, and
     how far past the margin it is.
   - `too_few`: give the count and leave it there.
4. Weigh a single result outside the margin. With eight situations checked, about one
   player in three has at least one there by chance alone. It means more when:
   - the gap is well past the margin (1.5 times or more);
   - a related situation points the same way (deciding sets and comebacks);
   - it holds in both halves of the career. Call `pressure` again with `until` and
     `since` set to a middle year.
5. When the question is about big matches, call it again with `category: ["grand_slam"]`
   or `opponent_rank_max: 10`. The level is worked out again for those matches. Samples
   shrink fast: expect `within_luck` or `too_few`.

**Worked example.** Kei Nishikori won 158 of 218 deciding sets (72.5%) where 60% was to
be expected: 12.5 points above, against a luck margin of 6.3. His comebacks after losing
the first set point the same way (36.6% against 29%, margin 5), and the deciding sets
hold in both halves of his career (to 2013 and from 2014). His tie-breaks and finals are
within luck. So: exceptional when a match goes the distance, not a "clutch
player" across the board.

## Across a tour

- "Who is best in deciding sets **for their level**": `pressure` with `tour` and
  `situation`, no player. "Who is worst": add `lowest_first`.
- "Who has the **best record** in deciding sets": `leaders` with
  `stat: "deciding_set_win_pct"` (or `tiebreak_win_pct`, `break_points_saved_pct`). That
  list mostly ranks the best players. Say which of the two questions you answered.
- Always pass on the line "Beyond luck". For ATP deciding sets, 9 of 458 players are
  above expectation by more than luck explains, and chance alone would put about 11 or 12
  there. That says the skill is rare or small. The top name may still be real when the
  gap is far past the margin.
- `min_sample` changes who is listed. Keep the default unless the user names a bar, and
  give the bar with the list.

## Writing it up

- Lead with the verdict in plain words, then the figures: "No more than his level
  explains: he won 65.1% of his tie-breaks, and a player of his level wins about 61.6%.
  The gap is within luck."
- Say "expected for their level", not "expected".
- Do not turn "within luck" into "average under pressure" for a great player: they still
  win most tight moments, because they are great.
- Never write "choker" as a finding. Write what fell short, by how much, and in how many
  matches.
- Do not compare a man's figures with a woman's: each tour has its own yardstick.

## Pitfalls to name

- **What the data cannot see.** There is no point-by-point record: no match points, no
  set points, no score at which a break point was played. Tie-breaks and break points are
  counts per match. A question about match points saved cannot be answered.
- **Break points** exist from 1991 (ATP) and 2003 (WTA, partly until 2016). Earlier
  players have none: not recorded, not zero.
- **Finals** are few. Even 30 finals leave a margin of about 15 points either way.
- **The yardstick is an estimate.** It rests on Elo forecasts, which know results and
  nothing about injuries, fatigue or a bad matchup.
- **Filters move the level.** With a filter, the player is read against their level in
  those matches only. Say which matches were used.
