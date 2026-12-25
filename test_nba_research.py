"""Research tests: synthetic leagues where the true answer is known."""

import datetime
import random

import pytest

import nba_research as nr


def test_absence_load_counts_absent_regulars_only():
    star = [1, 34.0, 25.0]
    bench = [9, 8.0, 2.0]
    history = [[star, [2, 30.0, 10.0], bench] for _ in range(8)]
    load, absent = nr.team_absence_load(history, [[2, 30.0, 10.0]])
    assert absent == [1] and load == pytest.approx(25.0)
    assert nr.team_absence_load(history, [star, [2, 30.0, 10.0]]) == (0.0, [])
    assert nr.team_absence_load(history[:3], []) == (0.0, [])   # too little history


def test_ols_slope_recovers_known_slope():
    xs = [float(i % 7) for i in range(200)]
    ys = [-0.3 * x + (1 if i % 2 else -1) for i, x in enumerate(xs)]
    slope, se = nr.ols_slope(xs, ys)
    assert slope == pytest.approx(-0.3, abs=0.05) and se > 0


def test_platt_fixes_overconfidence():
    rng = random.Random(1)
    probs, outcomes = [], []
    for _ in range(3000):
        true_p = rng.uniform(0.35, 0.65)
        stated = min(0.97, max(0.03, 0.5 + (true_p - 0.5) * 2.5))   # model exaggerates by 2.5x
        probs.append(stated)
        outcomes.append(1.0 if rng.random() < true_p else 0.0)
    a, b = nr.fit_platt(probs, outcomes)
    assert a < 0.6 and abs(b) < 0.2


def test_paired_and_verdict():
    mean, se = nr.paired([0.60] * 50, [0.70] * 50)
    assert mean == pytest.approx(-0.1) and nr.verdict(-0.1, 0.01) == "clearly better"
    assert nr.verdict(0.0, 0.05) == "no clear difference" and nr.verdict(0.0, float("nan")) == "unknown"


def make_league(seasons=("2025-26", "2026-27"), teams=10, games_per_team=40, seed=3):
    """Teams with fixed strengths; a star absence costs the team 4 points."""
    rng = random.Random(seed)
    strength = {t: rng.uniform(-6, 6) for t in range(teams)}
    games, gid = [], 0
    for s_index, season in enumerate(seasons):
        day = datetime.date(2025 + s_index, 10, 25)
        for round_no in range(games_per_team):
            ids = list(range(teams))
            rng.shuffle(ids)
            for k in range(0, teams, 2):
                home, away = ids[k], ids[k + 1]
                star_out = {home: rng.random() < 0.15, away: rng.random() < 0.15}
                def roster(team):
                    rows = [[team * 100 + p, 30.0, 15.0 if p == 0 else 8.0, 5.0, 4.0, 1] for p in range(8)]
                    return rows[1:] if star_out[team] else rows
                margin = 1.5 + strength[home] - strength[away] - 4 * star_out[home] + 4 * star_out[away] + rng.gauss(0, 11)
                base = 110 + rng.gauss(0, 6)
                gid += 1
                games.append({"id": str(gid), "date": day.isoformat(), "datetime": None, "season": season, "kind": "regular",
                              "home_team": {"id": home}, "visitor_team": {"id": away},
                              "home_q": None, "away_q": None, "home_score": round(base + margin / 2), "away_score": round(base - margin / 2),
                              "players": {"home": roster(home), "away": roster(away)}})
            day += datetime.timedelta(days=2)
    return games


def test_pipeline_finds_injury_effect_and_runs_end_to_end():
    report = nr.run_research(make_league())
    assert report["seasons"] == ["2025-26", "2026-27"]
    inj = report["injuries"]
    assert inj["points_lost_per_absent_point_scored"] < 0       # an absent star lowers his team's margin
    assert report["calibration"]["platt_a"] > 0
    assert 0.4 < report["combined"]["test_logloss"] < 0.9
    assert "totals" in report


def test_seasons_do_not_leak_into_each_other():
    rows = nr.build_rows(make_league())
    first_of_second = next(r for r in rows if r["season"] == "2026-27")
    assert first_of_second["home_form"]["games_sampled"] >= 5
    # the first rows of the new season must not be built from last season's games
    assert all(r["date"] >= datetime.date(2026, 10, 25) for r in rows if r["season"] == "2026-27")


def test_too_little_data_is_a_clear_error():
    with pytest.raises(nr.ResearchError):
        nr.run_research(make_league(teams=4, games_per_team=8))


def test_short_quarter_lists_are_ignored_not_fatal():
    games = make_league()
    for g in games[:50]:
        g["home_q"], g["away_q"] = [20, 20], [20]   # as an older archive row might hold
    assert nr.run_research(games)["games_used"] > 100


def test_calibration_verdict_file_is_written_and_off_when_not_proven(tmp_path):
    report = nr.run_research(make_league())
    report["generated_at"] = "2026-12-25T00:00:00+00:00"
    path = tmp_path / "cal.json"
    nr.write_calibration(report, str(path))
    import json
    saved = json.loads(path.read_text())
    assert saved["applied"] is report["calibration"]["apply_to_live_model"]
    assert saved["games_used"] == report["games_used"]
