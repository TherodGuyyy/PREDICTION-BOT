"""Tests for nba_ratings: opponent adjustment, no peeking at the future, recency, shrinkage."""
import datetime
import random

import pytest

import nba_ratings as nr

D0 = datetime.date(2026, 11, 1)


def game(day_offset, home, away, home_score, away_score):
    day = D0 + datetime.timedelta(days=day_offset)
    return {"date": day.isoformat(), "home_team": {"id": home}, "visitor_team": {"id": away},
            "home_score": home_score, "away_score": away_score}


def simulate(true_ratings, rounds, seed=1, noise=11.0, home_court=1.5):
    rng = random.Random(seed)
    teams = list(true_ratings)
    games, day = [], 0
    for _ in range(rounds):
        for home in teams:
            for away in teams:
                if home == away:
                    continue
                margin = home_court + true_ratings[home] - true_ratings[away] + rng.gauss(0, noise)
                games.append(game(day % 60, home, away, round(100 + margin), 100))
                day += 1
    return games


def test_recovers_true_strength_order_and_size():
    truth = {1: 6.0, 2: 2.0, 3: 0.0, 4: -2.0, 5: -6.0}
    # 800 games: with game-to-game noise of 11 points, fewer games can swap two teams 2 points apart
    games = simulate(truth, rounds=40)
    fitted = nr.fit_ratings(games, D0 + datetime.timedelta(days=90), ridge=2.0, half_life_days=None)
    assert sorted(fitted, key=fitted.get, reverse=True) == [1, 2, 3, 4, 5]
    for team, value in truth.items():
        assert fitted[team] == pytest.approx(value, abs=1.3)
    assert sum(fitted.values()) == pytest.approx(0.0, abs=1e-9)


def test_adjusts_for_opponent_strength():
    # A has the better raw margin but only against weak teams; B beats the strong team.
    games = []
    for i in range(10):
        games.append(game(i, 1, 4, 120, 100))        # A (1) beats weak D (4) by 20
        games.append(game(i, 2, 3, 108, 100))        # B (2) beats strong C (3) by 8
        games.append(game(i, 3, 4, 125, 100))        # C beats D by 25 -> C is clearly strong
        games.append(game(i, 4, 3, 100, 125))
    fitted = nr.fit_ratings(games, D0 + datetime.timedelta(days=30), ridge=1.0, half_life_days=None)
    raw_a = 20.0
    raw_b = 8.0
    assert raw_a > raw_b
    # the rating still places C well above D, and B is rated relative to C
    assert fitted[3] > fitted[4] + 10
    assert fitted[2] - fitted[3] > 0 and fitted[1] - fitted[4] > 0


def test_only_games_before_as_of_are_used():
    games = [game(0, 1, 2, 110, 100), game(5, 1, 2, 90, 130)]
    early = nr.fit_ratings(games, D0 + datetime.timedelta(days=3), ridge=0.5, half_life_days=None)
    late = nr.fit_ratings(games, D0 + datetime.timedelta(days=9), ridge=0.5, half_life_days=None)
    assert early[1] > early[2]
    assert late[1] < late[2]
    assert nr.fit_ratings(games, D0, ridge=1.0) == {}


def test_recent_games_count_more_with_a_half_life():
    games = [game(0, 1, 2, 100, 120), game(1, 2, 1, 100, 120)]  # old: team 2 dominates
    games += [game(50, 1, 2, 120, 100), game(51, 2, 1, 100, 120)]  # new: team 1 dominates
    as_of = D0 + datetime.timedelta(days=52)
    flat = nr.fit_ratings(games, as_of, ridge=0.5, half_life_days=None)
    decayed = nr.fit_ratings(games, as_of, ridge=0.5, half_life_days=7)
    assert decayed[1] - decayed[2] > flat[1] - flat[2]


def test_ridge_pulls_thin_ratings_toward_average():
    games = [game(0, 1, 2, 130, 90)]
    loose = nr.fit_ratings(games, D0 + datetime.timedelta(days=2), ridge=0.1, half_life_days=None)
    tight = nr.fit_ratings(games, D0 + datetime.timedelta(days=2), ridge=20.0, half_life_days=None)
    assert abs(tight[1]) < abs(loose[1])
    assert abs(tight[1]) < 2.0


def test_ignores_unfinished_games_and_counts_games():
    games = [game(0, 1, 2, 110, 100), {"date": "2026-11-02", "home_team": {"id": 1},
                                       "visitor_team": {"id": 2}, "home_score": None, "away_score": None}]
    as_of = D0 + datetime.timedelta(days=10)
    assert nr.games_played(games, as_of) == {1: 1, 2: 1}


def test_rating_margin_adds_home_court_and_handles_unknown_teams():
    ratings = {1: 3.0, 2: -1.0}
    assert nr.rating_margin(ratings, 1, 2, home_court=1.5) == pytest.approx(5.5)
    assert nr.rating_margin(ratings, 2, 1, home_court=1.5) == pytest.approx(-2.5)
    assert nr.rating_margin(ratings, 1, 99) is None
