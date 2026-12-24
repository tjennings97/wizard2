"""API tests for GET /users/me/metrics and GET /users/me/history (docs/api/openapi-spec.md,
PlayerMetrics and GameResultEntry; calculation rules in docs/product/prd.md, "How the metrics are
calculated").

Games are seeded straight into the database (rooms, games, rounds, round_players, game_results), as
the game engine would have written them, so each rule can be tested with exact numbers.
"""
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Sequence, Tuple

import pytest
from psycopg.types.json import Jsonb

from test_auth import assert_error

Round = Tuple[int, int]  # (bid, tricks won)


def score(bid: int, won: int) -> int:
    return 20 + 10 * won if bid == won else -10 * abs(bid - won)


class Seat:
    def __init__(
        self,
        user_id: str,
        outcome: str,
        rounds: Sequence[Round],
        drop_reason: Optional[str] = None,
        final_score: Optional[int] = None,
    ) -> None:
        self.user_id = user_id
        self.outcome = outcome
        self.rounds = list(rounds)
        self.drop_reason = drop_reason
        self.final_score = final_score if final_score is not None else sum(score(b, w) for b, w in self.rounds)


@pytest.fixture
def seed_game(db, cleanup):
    """Write a finished game. Returns its id. Rounds are numbered from 1 by position in each seat's list."""

    def _seed(
        seats: List[Seat],
        status: str = "complete",
        drop_reason: Optional[str] = None,
        room_round_count: Optional[int] = None,
        state_round_count: Optional[int] = None,
        started_at: Optional[datetime] = None,
        with_results: bool = True,
        bid_rule: Optional[str] = None,
    ) -> str:
        config = {} if room_round_count is None else {"round_count": room_round_count}
        if bid_rule is not None:
            config["bid_rule"] = bid_rule
        room_id = db.execute(
            "INSERT INTO rooms (state, host_user_id, config) VALUES ('closed', %s, %s) RETURNING id",
            (seats[0].user_id, Jsonb(config)),
        ).fetchone()[0]
        cleanup.room_ids.append(str(room_id))
        state = None if state_round_count is None else Jsonb({"config": {"roundCount": state_round_count}})
        game_id = db.execute(
            "INSERT INTO games (room_id, status, drop_reason, state, started_at) "
            "VALUES (%s, %s, %s, %s, %s) RETURNING id",
            (room_id, status, drop_reason, state, started_at or datetime.now(timezone.utc)),
        ).fetchone()[0]
        cleanup.game_ids.append(str(game_id))

        for n in range(1, max(len(s.rounds) for s in seats) + 1):
            playing = [s for s in seats if len(s.rounds) >= n]
            round_id = db.execute(
                "INSERT INTO rounds (game_id, round_number, dealer_user_id) VALUES (%s, %s, %s) RETURNING id",
                (game_id, n, playing[0].user_id),
            ).fetchone()[0]
            for pos, s in enumerate(playing, start=1):
                bid, won = s.rounds[n - 1]
                db.execute(
                    "INSERT INTO round_players (round_id, user_id, bid, tricks_won, score_delta, bid_position) "
                    "VALUES (%s, %s, %s, %s, %s, %s)",
                    (round_id, s.user_id, bid, won, score(bid, won), pos),
                )
        if with_results:
            for s in seats:
                db.execute(
                    "INSERT INTO game_results (game_id, user_id, final_score, outcome, drop_reason, rounds_played) "
                    "VALUES (%s, %s, %s, %s, %s, %s)",
                    (game_id, s.user_id, s.final_score, s.outcome, s.drop_reason, len(s.rounds)),
                )
        return str(game_id)

    return _seed


@pytest.fixture
def players(register, new_api):
    """Register n users, each on its own client. Returns [(client, user)]."""

    def _players(n: int, **overrides):
        out = []
        for _ in range(n):
            client = new_api()
            out.append((client, register(client, **overrides)["user"]))
        return out

    return _players


def exact(n: int, bid: int = 1) -> List[Round]:
    return [(bid, bid)] * n


class TestAuth:
    @pytest.mark.parametrize("path", ["/users/me/metrics", "/users/me/history"])
    def test_requires_auth(self, api, path):
        assert_error(api.get(path), 401, "UNAUTHORIZED")

    @pytest.mark.parametrize("path", ["/users/me/metrics", "/users/me/history"])
    def test_blocked_during_credential_change(self, api, register, db, path):
        user = register(api)["user"]
        db.execute("UPDATE users SET requires_credential_change = true WHERE id = %s", (user["id"],))
        assert_error(api.get(path), 403, "CREDENTIAL_CHANGE_REQUIRED")


class TestMetrics:
    def test_no_games(self, players):
        (client, _), = players(1)
        r = client.get("/users/me/metrics")
        assert r.status_code == 200, r.text
        assert r.json() == {
            "totalGames": 0,
            "wins": 0,
            "losses": 0,
            "incomplete": 0,
            "winRate": None,
            "averageScore": None,
            "roundsPlayed": 0,
            "averageScorePerRound": None,
            "totalTricksWon": 0,
            "bidAccuracyRate": None,
            "averageBidError": None,
            "overbidRate": None,
            "underbidRate": None,
            "perfectGames": 0,
            "perfectGamesByRounds": {},
            "winRateByPlayerCount": {},
            "completedGamesByPlayerCount": {},
        }

    def test_incomplete_games_excluded_from_win_rate_but_rounds_count(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        # Won: rounds (1,1) and (2,2) → 30 + 40 = 70.
        seed_game([Seat(u["id"], "win", [(1, 1), (2, 2)]), Seat(a["id"], "loss", [(0, 1), (0, 0)]), Seat(b["id"], "loss", [(1, 0), (1, 0)])])
        # Lost: (1,0) overbid, (0,0) exact → -10 + 20 = 10.
        seed_game([Seat(u["id"], "loss", [(1, 0), (0, 0)]), Seat(a["id"], "win", [(1, 1), (1, 1)]), Seat(b["id"], "loss", [(0, 0), (0, 1)])])
        # Server restart after one round: (3,1) overbid → -20.
        seed_game(
            [Seat(u["id"], "incomplete", [(3, 1)], "server_restart"), Seat(a["id"], "incomplete", [(0, 0)], "server_restart"),
             Seat(b["id"], "incomplete", [(0, 0)], "server_restart")],
            status="incomplete", drop_reason="server_restart",
        )
        m = me.get("/users/me/metrics").json()
        assert (m["totalGames"], m["wins"], m["losses"], m["incomplete"]) == (3, 1, 1, 1)
        assert m["winRate"] == 0.5
        assert m["averageScore"] == 40
        assert m["roundsPlayed"] == 5
        assert m["averageScorePerRound"] == pytest.approx((70 + 10 - 20) / 5)
        assert m["totalTricksWon"] == 1 + 2 + 0 + 0 + 1
        assert m["bidAccuracyRate"] == pytest.approx(3 / 5)
        assert m["overbidRate"] == pytest.approx(2 / 5)
        assert m["underbidRate"] == 0
        assert m["averageBidError"] == pytest.approx(3 / 5)

    def test_underbid_is_bid_below_tricks_won(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        seed_game([Seat(u["id"], "loss", [(0, 2), (2, 2)]), Seat(a["id"], "win", exact(2)), Seat(b["id"], "loss", exact(2, 0))])
        m = me.get("/users/me/metrics").json()
        assert (m["underbidRate"], m["overbidRate"], m["bidAccuracyRate"]) == (0.5, 0, 0.5)

    def test_co_winners_each_win(self, players, seed_game):
        (me, u), (them, a), (_, b) = players(3)
        seed_game([Seat(u["id"], "win", exact(1)), Seat(a["id"], "win", exact(1)), Seat(b["id"], "loss", [(0, 1)])])
        assert me.get("/users/me/metrics").json()["winRate"] == 1
        assert them.get("/users/me/metrics").json()["winRate"] == 1

    def test_perfect_games_by_round_count(self, players, seed_game):
        (me, u), (_, a), (_, b), (_, c) = players(4)
        others = lambda n: [Seat(a["id"], "loss", [(1, 0)] * n), Seat(b["id"], "loss", [(1, 0)] * n)]  # noqa: E731
        # Perfect: full length for the players at the start. 3 players: 20 rounds, the default
        # (60 // 3); 4 players: 15, from the engine's checkpoint.
        seed_game([Seat(u["id"], "win", exact(20))] + others(20))
        seed_game([Seat(u["id"], "win", exact(15))] + others(15) + [Seat(c["id"], "loss", [(1, 0)] * 15)],
                  state_round_count=15)
        # Not perfect: shortened by the host (from the checkpoint and from the room's config).
        seed_game([Seat(u["id"], "win", exact(8))] + others(8), state_round_count=8)
        seed_game([Seat(u["id"], "win", exact(8))] + others(8), room_round_count=8)
        # Not perfect: full length (60 // 4), but c quit along the way.
        seed_game([Seat(u["id"], "win", exact(15))] + others(15) + [Seat(c["id"], "incomplete", [(1, 0)] * 3, "player_quit")])
        # Not perfect: one miss; incomplete with every bid exact.
        seed_game([Seat(u["id"], "loss", exact(19) + [(1, 0)])] + others(20))
        seed_game([Seat(u["id"], "incomplete", exact(2), "mutual_end")] + others(2), status="incomplete",
                  drop_reason="mutual_end")
        m = me.get("/users/me/metrics").json()
        assert m["perfectGames"] == 2
        assert m["perfectGamesByRounds"] == {"15": 1, "20": 1}
        perfect = [e["roundCount"] for e in me.get("/users/me/history?limit=20").json()["data"] if e["perfect"]]
        assert sorted(perfect) == [15, 20]

    def test_win_rate_by_player_count(self, players, seed_game):
        everyone = players(5)
        (me, u) = everyone[0]
        ids = [p[1]["id"] for p in everyone]
        seed_game([Seat(u["id"], "win", exact(1))] + [Seat(i, "loss", [(1, 0)]) for i in ids[1:3]])
        seed_game([Seat(u["id"], "loss", [(1, 0)])] + [Seat(ids[1], "win", exact(1)), Seat(ids[2], "loss", [(1, 0)])])
        seed_game([Seat(u["id"], "win", exact(1))] + [Seat(i, "loss", [(1, 0)]) for i in ids[1:5]])
        seed_game([Seat(u["id"], "incomplete", exact(1), "player_quit")] + [Seat(i, "loss", [(1, 0)]) for i in ids[1:4]])
        m = me.get("/users/me/metrics").json()
        assert m["winRateByPlayerCount"] == {"3": 0.5, "5": 1}
        assert m["completedGamesByPlayerCount"] == {"3": 2, "5": 1}

    def test_game_in_progress_does_not_count(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        seed_game([Seat(u["id"], "win", exact(2)), Seat(a["id"], "loss", exact(2, 0)), Seat(b["id"], "loss", exact(2, 0))],
                  status="in_progress", with_results=False)
        m = me.get("/users/me/metrics").json()
        assert (m["totalGames"], m["roundsPlayed"]) == (0, 0)


class TestHistory:
    def test_entry_fields(self, players, seed_game, db):
        (me, u), (_, a), (_, b), (_, c) = players(4)
        game_id = seed_game(
            [
                Seat(u["id"], "loss", [(1, 1), (2, 0), (0, 1)]),  # 30 - 20 - 10 = 0
                Seat(a["id"], "win", exact(3)),  # 90
                Seat(b["id"], "win", exact(3)),  # 90
                Seat(c["id"], "incomplete", [(1, 1)], "player_quit"),
            ],
            room_round_count=7,
        )
        db.execute("UPDATE users SET display_name = 'Renamed' WHERE id = %s", (a["id"],))
        r = me.get("/users/me/history")
        assert r.status_code == 200, r.text
        body = r.json()
        assert (body["total"], body["page"], body["limit"]) == (1, 1, 20)
        e = body["data"][0]
        assert e["gameId"] == game_id
        assert (e["outcome"], e["dropReason"], e["leftEarly"], e["finalScore"]) == ("loss", None, False, 0)
        # Ties share 1st; the next place is 3rd. Only the three who finished are ranked.
        assert (e["placement"], e["placementOf"]) == (3, 3)
        assert e["perfect"] is False
        assert e["bidRecord"] == {"exact": 1, "overbid": 1, "underbid": 1}
        assert (e["roundsPlayed"], e["playerCount"], e["roundCount"]) == (3, 4, 7)
        assert e["bidRule"] == "uneven"  # nothing stored: the room default
        assert e["playedAt"].endswith("Z")
        names = [(o["displayName"], o["outcome"]) for o in e["opponents"]]
        assert names[2] == ("Test Player", "incomplete")  # lowest final score last
        assert sorted(names[:2]) == [("Renamed", "win"), ("Test Player", "win")]  # current names
        assert {o["userId"] for o in e["opponents"]} == {a["id"], b["id"], c["id"]}
        assert set(e["opponents"][0]["avatarConfig"]) == {"head", "skin", "face", "hair"}

    def test_co_winner_placement(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        seed_game([Seat(u["id"], "win", exact(2)), Seat(a["id"], "win", exact(2)), Seat(b["id"], "loss", [(0, 1), (0, 1)])])
        e = me.get("/users/me/history").json()["data"][0]
        assert (e["placement"], e["placementOf"], e["perfect"]) == (1, 3, True)

    def test_incomplete_entry(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        seed_game(
            [Seat(u["id"], "incomplete", [(1, 1)], "time_limit"), Seat(a["id"], "incomplete", [(1, 0)], "time_limit"),
             Seat(b["id"], "incomplete", [(0, 0)], "time_limit")],
            status="incomplete", drop_reason="time_limit",
        )
        e = me.get("/users/me/history").json()["data"][0]
        assert (e["outcome"], e["dropReason"], e["placement"], e["placementOf"], e["perfect"]) == (
            "incomplete", "time_limit", None, None, False)

    def test_newest_first_paging_and_filter(self, players, seed_game):
        (me, u), (_, a), (_, b) = players(3)
        now = datetime.now(timezone.utc)
        ids = []
        for i, outcome in enumerate(["win", "loss", "win", "loss", "win"]):
            other = "loss" if outcome == "win" else "win"
            ids.append(seed_game(
                [Seat(u["id"], outcome, exact(1)), Seat(a["id"], other, exact(1)), Seat(b["id"], "loss", [(1, 0)])],
                started_at=now - timedelta(hours=5 - i),
            ))
        newest_first = list(reversed(ids))
        p1 = me.get("/users/me/history", params={"limit": 2}).json()
        p3 = me.get("/users/me/history", params={"limit": 2, "page": 3}).json()
        assert p1["total"] == 5 and [e["gameId"] for e in p1["data"]] == newest_first[:2]
        assert [e["gameId"] for e in p3["data"]] == newest_first[4:]
        wins = me.get("/users/me/history", params={"outcome": "win"}).json()
        assert wins["total"] == 3 and {e["outcome"] for e in wins["data"]} == {"win"}

    def test_only_own_games(self, players, seed_game):
        (me, u), (_, a), (_, b), (other, d) = players(4)
        seed_game([Seat(u["id"], "win", exact(1)), Seat(a["id"], "loss", [(1, 0)]), Seat(b["id"], "loss", [(1, 0)])])
        assert other.get("/users/me/history").json() == {"data": [], "total": 0, "page": 1, "limit": 20}
        assert other.get("/users/me/metrics").json()["totalGames"] == 0

    @pytest.mark.parametrize(
        "params,field",
        [({"page": "0"}, "page"), ({"page": "1000001"}, "page"), ({"limit": "101"}, "limit"), ({"limit": "x"}, "limit"),
         ({"outcome": "draw"}, "outcome"), ({"bid_rule": "even"}, "bid_rule")],
    )
    def test_invalid_query_is_400(self, players, params: Dict[str, str], field: str):
        (me, _), = players(1)
        r = me.get("/users/me/history", params=params)
        assert_error(r, 400, "VALIDATION_ERROR")
        assert field in r.json()["details"]["fields"]


class TestBidRuleFilter:
    """?bid_rule= on both routes: only the games played under that bid rule."""

    def seed_three(self, players, seed_game, db):
        (me, u), (_, a), (_, b) = players(3)
        now = datetime.now(timezone.utc)
        ids = {}
        # Uneven: a win with one exact round. Open: a loss, overbid. Blind: a win, two exact rounds.
        ids["uneven"] = seed_game(
            [Seat(u["id"], "win", exact(1)), Seat(a["id"], "loss", [(1, 0)]), Seat(b["id"], "loss", [(1, 0)])],
            bid_rule="uneven", started_at=now - timedelta(hours=3),
        )
        ids["open"] = seed_game(
            [Seat(u["id"], "loss", [(2, 0)]), Seat(a["id"], "win", exact(1)), Seat(b["id"], "loss", [(1, 0)])],
            bid_rule="open", started_at=now - timedelta(hours=2),
        )
        # Blind, recorded only in the games.state checkpoint (no room config): still found.
        ids["blind"] = seed_game(
            [Seat(u["id"], "win", exact(2)), Seat(a["id"], "loss", [(1, 0), (1, 0)]), Seat(b["id"], "loss", [(1, 0), (1, 0)])],
            started_at=now - timedelta(hours=1),
        )
        db.execute(
            "UPDATE games SET state = %s WHERE id = %s",
            (Jsonb({"config": {"roundCount": 2, "bidRule": "blind"}}), ids["blind"]),
        )
        return me, ids

    def test_metrics_by_bid_rule(self, players, seed_game, db):
        me, _ = self.seed_three(players, seed_game, db)
        every = me.get("/users/me/metrics").json()
        assert (every["totalGames"], every["wins"], every["roundsPlayed"]) == (3, 2, 4)
        by_rule = {rule: me.get("/users/me/metrics", params={"bid_rule": rule}).json() for rule in ("open", "uneven", "blind")}
        assert {k: (m["totalGames"], m["wins"], m["losses"], m["roundsPlayed"]) for k, m in by_rule.items()} == {
            "open": (1, 0, 1, 1),
            "uneven": (1, 1, 0, 1),
            "blind": (1, 1, 0, 2),
        }
        assert by_rule["open"]["bidAccuracyRate"] == 0
        assert by_rule["blind"]["bidAccuracyRate"] == 1

    def test_history_by_bid_rule(self, players, seed_game, db):
        me, ids = self.seed_three(players, seed_game, db)
        every = me.get("/users/me/history").json()
        assert [(e["gameId"], e["bidRule"]) for e in every["data"]] == [
            (ids["blind"], "blind"), (ids["open"], "open"), (ids["uneven"], "uneven")]
        blind = me.get("/users/me/history", params={"bid_rule": "blind"}).json()
        assert blind["total"] == 1 and [e["gameId"] for e in blind["data"]] == [ids["blind"]]
        # Combined with the outcome filter: both must match.
        uneven_wins = me.get("/users/me/history", params={"bid_rule": "uneven", "outcome": "win"}).json()
        assert uneven_wins["total"] == 1 and [e["gameId"] for e in uneven_wins["data"]] == [ids["uneven"]]
        open_wins = me.get("/users/me/history", params={"bid_rule": "open", "outcome": "win"}).json()
        assert open_wins == {"data": [], "total": 0, "page": 1, "limit": 20}

    def test_invalid_metrics_bid_rule_is_400(self, players):
        (me, _), = players(1)
        r = me.get("/users/me/metrics", params={"bid_rule": "even"})
        assert_error(r, 400, "VALIDATION_ERROR")
        assert "bid_rule" in r.json()["details"]["fields"]
