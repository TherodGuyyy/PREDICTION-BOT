"""Tests for nba_backtest: honest bookkeeping (no peeking), metrics, and an end-to-end run on a fake season."""
import datetime
import math
import random

import pytest

import nba_backtest as bt

START = datetime.date(2026, 10, 20)


def fake_game(game_id, day, home, away, home_score, away_score):
    return {"id": game_id, "date": (START + datetime.timedelta(days=day)).isoformat(), "datetime": None,
            "home_team": {"id": home}, "visitor_team": {"id": away},
            "home_score": home_score, "away_score": away_score, "home_q": None, "away_q": None,
            "state": "final", "status": "post"}


def fake_season(days=40, teams=10, seed=5, noise=11.0):
    rng = random.Random(seed)
    strength = {t: rng.gauss(0, 4) for t in range(1, teams + 1)}
    games, gid = [], 0
    for day in range(days):
        order = list(strength)
        rng.shuffle(order)
        for i in range(0, teams - 1, 2):
            home, away = order[i], order[i + 1]
            margin = 1.5 + strength[home] - strength[away] + rng.gauss(0, noise)
            gid += 1
            games.append(fake_game(gid, day, home, away, round(105 + margin / 2), round(105 - margin / 2)))
    return games


def test_summarize_matches_hand_calculation():
    s = bt.summarize([10, -10], [10, -10], sigma=10.0)
    p = 0.8413447
    assert s["hit_rate"] == 1.0
    assert s["brier"] == pytest.approx((1 - p) ** 2, abs=1e-4)
    assert s["logloss"] == pytest.approx(-math.log(p), abs=1e-4)
    assert s["margin_mae"] == 0.0


def test_paired_difference_sign_and_error():
    mean, se = bt.paired_difference([0.60, 0.62, 0.58, 0.61], [0.70, 0.71, 0.69, 0.72])
    assert mean < 0 and se > 0                     # first list has lower loss, so it is better
    assert bt.paired_difference([0.5], [0.4])[0] == pytest.approx(0.1)
    assert math.isnan(bt.paired_difference([0.5], [0.4])[1])


def test_samples_only_use_earlier_games():
    games = fake_season(days=25)
    samples = bt.build_samples(games)
    assert samples, "expected some samples"
    first_day = min(s["date"] for s in samples)
    # no sample can come from the first days of the season: teams need prior games
    assert first_day > START + datetime.timedelta(days=4)
    # changing a LATER game's score must not change an EARLIER sample's form
    target = samples[0]
    tampered = [dict(g) for g in games]
    for g in tampered:
        if g["date"] > target["date"].isoformat():
            g["home_score"], g["away_score"] = 200, 0
    again = bt.build_samples(tampered)[0]
    assert again["home_form"] == target["home_form"] and again["away_form"] == target["away_form"]


def test_config_grid_has_one_copy_of_the_live_model():
    all_configs = list(bt.configs())
    assert all_configs.count(bt.LIVE) == 1
    assert len({tuple(sorted(c.items(), key=lambda kv: kv[0])) for c in all_configs}) == len(all_configs)


def test_end_to_end_on_a_fake_season(monkeypatch):
    monkeypatch.setattr(bt, "GRID", {"ridge": (10.0,), "half_life": (60, None), "scale": (1.0,),
                                     "blend": (0.0, 0.5, 1.0), "hc": (1.5,)})
    report = bt.run_experiment(fake_season(days=60, teams=14))
    assert report["train_games"] > 0 and report["test_games"] > 0
    assert report["train_dates"][1] <= report["test_dates"][0]          # test is strictly newer
    live = report["live_model"]["test"]
    ratings = report["best_ratings_only_on_train"]
    # in a world where teams really have fixed strengths, season-long ratings beat last-10 form
    assert ratings["test"]["logloss"] < live["logloss"]
    assert ratings["test_logloss_change_vs_live"] < 0
    assert live["logloss"] < report["coin_flip_logloss"] + 0.05


def test_missing_setting_group_is_reported_as_none_not_a_crash(monkeypatch):
    monkeypatch.setattr(bt, "GRID", {"ridge": (10.0,), "half_life": (60,), "scale": (1.0,),
                                     "blend": (0.0, 1.0), "hc": (1.5,)})
    report = bt.run_experiment(fake_season(days=60, teams=14))
    assert report["best_blend_on_train"] is None
    assert report["best_ratings_only_on_train"] is not None
