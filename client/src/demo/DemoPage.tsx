import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { GameValueProvider, HOLD_LIMIT_MS, reducer, type CoachTip, type GameValue } from '../context/GameContext';
import { DemoGameScreen } from '../pages/Game';
import { serverNow } from '../socket/serverClock';
import { TutorialRunner } from './runner';

/**
 * The tutorial demo at /demo (docs/product/ui-ux-flows.md, Tutorial demo): the real game board,
 * driven by a game running in the browser (TutorialRunner) instead of the server, with coaching
 * above the table. Opened from the lobby's account menu. Nothing is saved; leaving, or the
 * countdown on the game-over screen, returns to the lobby.
 */
export default function DemoPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [game, dispatch] = useReducer(reducer, null);
  const [coach, setCoach] = useState<CoachTip | null>(null);
  const runnerRef = useRef<TutorialRunner | null>(null);

  const userId = user?.id;
  useEffect(() => {
    if (!user) return;
    let toLobby: ReturnType<typeof setTimeout> | undefined;
    const runner = new TutorialRunner(
      { id: user.id, displayName: user.displayName, avatarConfig: user.avatarConfig },
      {
        dispatch,
        coach: setCoach,
        finished: (closesAt) => {
          toLobby = setTimeout(() => navigate('/'), Math.max(0, closesAt - serverNow()));
        },
      },
    );
    runnerRef.current = runner;
    runner.start();
    return () => {
      runner.stop();
      clearTimeout(toLobby);
      runnerRef.current = null;
    };
    // A new runner only for a different user; the name and avatar are read once, at the start.
  }, [userId, navigate]);

  // Closing the round summary also lets the tutorial go on to the next round.
  const dismissSummary = useCallback(() => {
    dispatch({ type: 'dismiss_summary' });
    runnerRef.current?.releaseHold();
  }, []);
  // As in a live game: if the round summary is never closed, release the held events anyway.
  const holding = !!game?.held;
  useEffect(() => {
    if (!holding) return;
    const t = setTimeout(dismissSummary, HOLD_LIMIT_MS);
    return () => clearTimeout(t);
  }, [holding, dismissSummary]);

  const value = useMemo<GameValue>(
    () => ({
      game,
      leave: async () => navigate('/'),
      coach,
      isDemo: true,
      lobbyNotice: null,
      selectTrump: (suit) => {
        dispatch({ type: 'clear_error' });
        runnerRef.current?.selectTrump(suit);
      },
      placeBid: (bid) => {
        dispatch({ type: 'clear_error' });
        runnerRef.current?.placeBid(bid);
      },
      playCard: (card) => {
        dispatch({ type: 'clear_error' });
        runnerRef.current?.playCard(card);
      },
      // The tutorial never drops a player, so never asks this.
      chooseContinueOrEnd: () => {},
      dismissSummary,
      clearNotice: () => dispatch({ type: 'clear_notice' }),
      clearLobbyNotice: () => {},
      clearError: () => dispatch({ type: 'clear_error' }),
    }),
    [game, coach, navigate, dismissSummary],
  );

  return (
    <GameValueProvider value={value}>
      {game ? <DemoGameScreen game={game} /> : <p className="page muted">Dealing…</p>}
    </GameValueProvider>
  );
}
