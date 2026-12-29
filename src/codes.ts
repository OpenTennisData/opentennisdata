// What the codes and the less obvious columns mean. Served by data_coverage
// (include_schema) so an agent writing SQL does not have to guess.

export const CODES: Record<string, Record<string, string>> = {
  category: {
    grand_slam: 'Australian Open, Roland Garros, Wimbledon, US Open',
    masters: 'ATP Masters 1000; WTA 1000 / Premier Mandatory; WTA Tier I',
    tour_finals: 'ATP Finals / Masters Cup, WTA Finals and the WTA Elite Trophy',
    tour: 'Other tour-level events: ATP 250 and 500 (the source does not tell them apart), WTA 500/250, Premier, International, Tiers II–V',
    olympics: 'Olympic singles',
    team: 'Davis Cup, Fed Cup / BJK Cup, ATP Cup, United Cup, Laver Cup and other team events (no titles counted)',
    challenger: 'ATP Challenger, WTA 125 (not in version 1)',
    itf: 'ITF / Futures / Satellites (not in version 1)',
    other: 'Next Gen Finals and anything unclassified (not tour-level, not in W-L or Elo)',
  },
  level: {
    G: 'Grand Slam', M: 'ATP Masters 1000', A: 'ATP tour-level (250/500/other)', F: 'Tour Finals', D: 'Davis Cup / Fed Cup / BJK Cup',
    O: 'Olympics', PM: 'WTA Premier Mandatory / 1000', P: 'WTA Premier / 500', I: 'WTA International / 250',
    T1: 'WTA Tier I', T2: 'WTA Tier II', T3: 'WTA Tier III', T4: 'WTA Tier IV', T5: 'WTA Tier V', W: 'WTA tour event (older, untiered)',
    C: 'Challenger / WTA 125', S: 'Satellite / Futures', E: 'WTA other (1970–87)', CC: 'WTA other (1996–2003)', J: 'WTA other (1969–73)',
  },
  round: {
    R128: 'first round of a 128 draw', R64: 'round of 64', R32: 'round of 32', R16: 'round of 16', QF: 'quarterfinal',
    SF: 'semifinal', F: 'final', RR: 'round robin (Tour Finals, team ties)', BR: 'bronze-medal match (Olympics)',
    ER: 'early round (older events)', Q1: 'qualifying round 1 (Q1–Q5)',
  },
  entry: {
    Q: 'qualifier', WC: 'wild card', LL: 'lucky loser', SE: 'special exempt', PR: 'protected ranking', ALT: 'alternate',
    JE: 'junior exempt', ITF: 'ITF entry', SR: 'special ranking', A: 'alternate',
  },
  outcome: {
    completed: 'played to the end', retirement: 'a player retired during the match (score has RET)',
    walkover: 'not played (W/O): not counted in W-L, Elo, streaks or H2H tallies',
    default: 'a player was defaulted (DEF)', abandoned: 'abandoned (ABD)', unknown: 'no score in the source',
  },
  hand: { R: 'right-handed', L: 'left-handed', A: 'ambidextrous' },
};

export const COLUMN_NOTES: Record<string, string> = {
  ids: "Player ids are tour + source id: 'atp:104925'. ATP and WTA ids overlap, so never join on the number alone. A player only TennisMyLife has gets its id there: 'atp:tml-m0x5'. tournament_id is 'atp:2019-540'; match_id adds round and match number.",
  year: 'The season: the source file\'s year. An event starting in late December counts in the season it opens.',
  tourney_date: 'The tournament start date (usually a Monday), not the day the match was played. Order matches inside an event by round_order.',
  event_id: "One event across years ('atp:indian-wells-masters'), linked by tournament code and name. event_name is the latest edition's name.",
  tour_level: 'Main draw of a Grand Slam, Masters/1000, other tour event, Tour Finals, Olympics or team event. Version 1 holds only these (and Next Gen Finals, category other).',
  score: "The winner's side first. player_matches.player_score is turned around for the player. 7-6(5): tiebreak, 5 = the set loser's points. [10-8]: match tiebreak.",
  sets: 'Parsed score: list of {winner_games, loser_games, tiebreak_points, match_tiebreak, tiebreak, finished}. w_sets / l_sets count finished sets only.',
  stats: 'w_* / l_* are the winner\'s / loser\'s serve numbers as integer totals (Sackmann\'s names): ace, df, svpt (serve points), 1stIn, 1stWon, 2ndWon, SvGms (service games), bpSaved, bpFaced. Return numbers are the opponent\'s serve numbers turned around.',
  source: "Where the match comes from: 'tennis_abstract', or 'tennismylife' for events after the Tennis Abstract archive ends (June 2026). stats_source is the same for its serve numbers (empty when it has none); a few team ties of early 2026 also have their minutes from TennisMyLife. The dataset_info table's tennismylife entry counts what was added. WTA ranks at TennisMyLife events can be from a week or two before or after the start; where they are known to be wrong they are left empty.",
  has_stats: "Both sides have serve-point numbers (aces, 1st/2nd serve points, break points). ATP tour-level from 1991; WTA from 2003, partial until 2015. About 100 matches have none because the source's cannot be right: fewer points than the score takes. dataset_info's statistics_left_out entry lists them.",
  has_game_stats: 'has_stats and service games too: needed for hold and break rates. WTA matches before 2015 mostly lack service games.',
  ranks: 'winner_rank / loser_rank and points are as of the tournament start. Rankings: ATP from August 1973 (2-10 lists a year until 1976, 32-45 a year until 1985), WTA from 1984. Modern years have about 45 lists a year, and none while rankings were frozen in 2020. Counting lists undercounts official weeks (at No. 1, in the top 10). Gaps are left as gaps.',
  player_matches: 'A view: every match twice, once from each player\'s side (won, player_score, opponent_*, ace/df/... for the player, opp_* for the opponent). Use it for anything per player.',
  elo_ratings: "One row per player per match: elo_before/after (overall), surface_elo_before/after, win_prob and surface_win_prob (the raw Elo expectations the rating update used), and forecast_win_prob: the calibrated pre-match chance (half overall, half surface rating gap, scaled per tour and best-of; see elo_calibration). Use forecast_win_prob for 'the chance Elo gave' and for upsets. The rating on a date is the last row with date <= it; order by match_order. Ratings of players with under 20 rated matches are still settling (matches_played). WTA and ATP ratings are separate scales.",
  elo_calibration: "Per tour, best_of and basis ('blend' = half overall, half surface gap; 'overall'): the factor k fitted by log loss on completed matches between players with 20+ rated matches. Forecast = 1 / (1 + 10^(-k * gap / 400)). k < 1 means raw Elo is too sure of the favourite (best of 3); k near 1 means it is calibrated (ATP best of 5).",
  charted_matches: "One row per player per match that volunteers of the Tennis Abstract Match Charting Project charted shot by shot; join player_matches on match_id and player_id. Counts for the whole match: points and points_won, serve_points, rally_1_3 / 4_6 / 7_9 / 10_plus (points by number of shots, the serve included) and *_won, net_points, winners (aces included), unforced_errors (double faults included), forehand_/backhand_ winners and errors, serve1_* (first serves in, by court and direction). played_on is the day of the match. Not a random sample, and empty in a copy built without these files. Compare players only within a tour, on the same surface and in the same years; sum counts before dividing; want 10 or more matches.",
  coverage: 'Share of filled values per column, by table, tour, year, category and level, measured at build time (filled_share 0–1).',
};
