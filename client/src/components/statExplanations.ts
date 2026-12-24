/**
 * How each stat on the profile is calculated, in the words players see (docs/product/ui-ux-flows.md,
 * "Profile — Stats and history"). The single source for this text: any later view of the same
 * figures (such as the analytics dashboard) should reuse it rather than rewording it.
 */
export const STAT_EXPLANATIONS = {
  gamesPlayed: "Every game you were dealt into, including ones that ended early.",
  winRate:
    "Wins ÷ completed games. Games that ended early (someone left, the server restarted, the 3-hour limit) don't count. Tied top scores all count as wins.",
  bidAccuracy:
    "Rounds where you won exactly the tricks you bid ÷ all rounds you've played, including rounds from games that ended early. Rounds that were cancelled and re-dealt don't count.",
  overUnder:
    'Overbid: you bid more tricks than you won. Underbid: you bid fewer tricks than you won. Each is shown as a share of all rounds you\'ve played.',
  averageBidError: 'On average, how many tricks your bid was off by. Exact rounds count as 0.',
  averageScorePerRound: "Your total points ÷ rounds you've played, including rounds from games that ended early.",
  perfectGames:
    'Full-length games, the most rounds for the number of players, where every one of your bids was exact and nobody left the game. Grouped by how many rounds the game had.',
  winRateByPlayers:
    "Win rate for completed games of each size, by the number of players at the start. Sizes you haven't completed a game at aren't shown.",
  historyFootnote:
    'Placement: tied players share a place (1st, 1st, 3rd). Games that ended early show no placement, just the reason they ended. Opponents are shown with their current name and avatar.',
} as const;
