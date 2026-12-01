import { isPerfect, summarize, type GameTally } from './stats';

/** A finished game for one player; rounds given as [bid, tricksWon] pairs, scored per the rules. */
function game(outcome: GameTally['outcome'], rounds: [number, number][], extra: Partial<GameTally> = {}): GameTally {
  const record = { exact: 0, overbid: 0, underbid: 0 };
  let scoreSum = 0;
  let tricksWon = 0;
  let bidErrorSum = 0;
  for (const [bid, won] of rounds) {
    if (bid === won) record.exact++;
    else if (bid > won) record.overbid++;
    else record.underbid++;
    scoreSum += bid === won ? 20 + 10 * won : -10 * Math.abs(bid - won);
    tricksWon += won;
    bidErrorSum += Math.abs(bid - won);
  }
  return { outcome, finalScore: scoreSum, playerCount: 4, roundCount: rounds.length, bidRecord: record, scoreSum, tricksWon, bidErrorSum, ...extra };
}

describe('summarize', () => {
  it('gives zero counts, null rates and empty breakdowns for a player with no games', () => {
    expect(summarize([])).toEqual({
      totalGames: 0,
      wins: 0,
      losses: 0,
      incomplete: 0,
      winRate: null,
      averageScore: null,
      roundsPlayed: 0,
      averageScorePerRound: null,
      totalTricksWon: 0,
      bidAccuracyRate: null,
      averageBidError: null,
      overbidRate: null,
      underbidRate: null,
      perfectGames: 0,
      perfectGamesByRounds: {},
      winRateByPlayerCount: {},
      completedGamesByPlayerCount: {},
    });
  });

  it('leaves incomplete games out of win rate and average score but counts their rounds', () => {
    const m = summarize([
      game('win', [[1, 1], [2, 2]]), // 30 + 40 = 70
      game('loss', [[1, 0], [0, 0]]), // -10 + 20 = 10
      game('incomplete', [[3, 1]], { finalScore: -20 }), // -20
    ]);
    expect(m).toMatchObject({ totalGames: 3, wins: 1, losses: 1, incomplete: 1, winRate: 0.5, averageScore: 40 });
    expect(m.roundsPlayed).toBe(5);
    expect(m.averageScorePerRound).toBe((70 + 10 - 20) / 5);
    expect(m.totalTricksWon).toBe(1 + 2 + 0 + 0 + 1);
    expect(m.bidAccuracyRate).toBe(3 / 5);
    expect(m.overbidRate).toBe(2 / 5);
    expect(m.underbidRate).toBe(0);
    expect(m.averageBidError).toBe((1 + 2) / 5);
  });

  it('has no win rate when every game is incomplete, but still has round figures', () => {
    const m = summarize([game('incomplete', [[1, 2]])]);
    expect(m.winRate).toBeNull();
    expect(m.averageScore).toBeNull();
    expect(m.underbidRate).toBe(1);
    expect(m.winRateByPlayerCount).toEqual({});
  });

  it('counts overbid as bid above tricks won and underbid as bid below', () => {
    const m = summarize([game('loss', [[3, 1], [0, 2], [0, 1], [2, 2]])]);
    expect(m.overbidRate).toBe(1 / 4);
    expect(m.underbidRate).toBe(2 / 4);
    expect((m.bidAccuracyRate ?? 0) + (m.overbidRate ?? 0) + (m.underbidRate ?? 0)).toBeCloseTo(1);
  });

  it('counts perfect games by round count, completed games only', () => {
    const m = summarize([
      game('win', Array.from({ length: 8 }, () => [1, 1] as [number, number])),
      game('loss', Array.from({ length: 8 }, () => [0, 0] as [number, number])),
      game('win', Array.from({ length: 20 }, () => [1, 1] as [number, number])),
      game('incomplete', [[1, 1], [1, 1]], { roundCount: 12 }),
      game('win', [[1, 1], [1, 0]]),
    ]);
    expect(m.perfectGames).toBe(3);
    expect(m.perfectGamesByRounds).toEqual({ '8': 2, '20': 1 });
  });

  it('breaks win rate down by starting player count, only for counts with a completed game', () => {
    const m = summarize([
      game('win', [[1, 1]], { playerCount: 3 }),
      game('loss', [[1, 0]], { playerCount: 3 }),
      game('win', [[1, 1]], { playerCount: 10 }),
      game('incomplete', [[1, 1]], { playerCount: 5 }),
    ]);
    expect(m.winRateByPlayerCount).toEqual({ '3': 0.5, '10': 1 });
    expect(m.completedGamesByPlayerCount).toEqual({ '3': 2, '10': 1 });
    expect(Object.keys(m.winRateByPlayerCount)).toEqual(['3', '10']);
  });
});

describe('isPerfect', () => {
  it('is false for an incomplete game even with every bid exact', () => {
    expect(isPerfect({ outcome: 'incomplete', bidRecord: { exact: 5, overbid: 0, underbid: 0 } })).toBe(false);
  });
  it('is false with no scored rounds', () => {
    expect(isPerfect({ outcome: 'win', bidRecord: { exact: 0, overbid: 0, underbid: 0 } })).toBe(false);
  });
});
