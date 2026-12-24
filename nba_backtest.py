"""
Walk-forward backtest: does opponent-adjusted team strength predict NBA games
better than the live "last 10 games" form?

HOW IT STAYS HONEST
  * Walk-forward: every game is predicted using ONLY games played before it.
  * Train/test split by date: settings are chosen on the older 60% of games and
    judged on the newer 40%, which the choosing never saw.
  * The headline number is the test-period improvement over the live model,
    with its uncertainty (a standard error), not the best number found.

Compared per game (all use the same home-court, rest and normal-curve logic):
  form      the live model: last-10-games point difference (shrunk by 0.6)
  ratings   ridge opponent-adjusted ratings from the whole season (nba_ratings.py)
  blend     a weighted mix of the two

Run by .github/workflows/nba-backtest.yml (needs BALLDONTLIE_API_KEY) and
saved to nba_backtest_report.json.
"""

import datetime
import itertools
import json
import math
import os
from statistics import NormalDist, pstdev

import nba_model as nm
import nba_ratings as nr
from nba_stats_fetcher import (
    REGULAR_SEASON_START, BalldontlieClient, NbaDataError, compute_team_form, normalize_game,
)
from structured_logging import get_logger

log = get_logger("nba_backtest")

REPORT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nba_backtest_report.json")
TRAIN_FRACTION = 0.6
PROB_FLOOR = 1e-4
NORMAL = NormalDist()

GRID = {
    "ridge": (5.0, 10.0, 20.0),
    "half_life": (30, 60, None),
    "scale": (0.7, 0.85, 1.0),
    "blend": (0.0, 0.5, 0.7, 1.0),   # 0.0 = the live form model, 1.0 = ratings only
    "hc": (1.0, 1.5, 2.0),
}
LIVE = {"ridge": 10.0, "half_life": 60, "scale": 1.0, "blend": 0.0, "hc": nm.HOME_COURT_POINTS}


# ---------------------------------------------------------------- pure helpers

def build_samples(games):
    """
    One sample per finished game that both teams have enough prior games for.
    Each sample carries the two teams' forms computed from earlier games only.
    """
    finished = sorted((g for g in games if g.get("home_score") is not None and g.get("away_score") is not None),
                      key=lambda g: (g["date"], g.get("datetime") or ""))
    samples = []
    for game in finished:
        day = datetime.date.fromisoformat(game["date"])
        prior = [g for g in finished if g["date"] < game["date"]]
        home_form = compute_team_form(prior, game["home_team"]["id"], day)
        away_form = compute_team_form(prior, game["visitor_team"]["id"], day)
        if home_form is None or away_form is None:
            continue
        samples.append({
            "date": day, "home_id": game["home_team"]["id"], "away_id": game["visitor_team"]["id"],
            "actual_margin": game["home_score"] - game["away_score"],
            "home_form": home_form, "away_form": away_form,
        })
    return samples


def predicted_margin(sample, cfg, ratings):
    """Margin for one sample under one configuration. `ratings` were fitted on games before the sample."""
    rest = nm._rest_points(sample["home_form"], sample["away_form"])
    form_margin = cfg["hc"] + rest + nm.FORM_SHRINK * (
        sample["home_form"]["avg_point_diff"] - sample["away_form"]["avg_point_diff"])
    if cfg["blend"] == 0.0:
        return form_margin
    gap = ratings[sample["home_id"]] - ratings[sample["away_id"]]
    rating_margin = cfg["hc"] + rest + cfg["scale"] * gap
    return cfg["blend"] * rating_margin + (1 - cfg["blend"]) * form_margin


def game_losses(actual_margin, margin, sigma):
    """(brier, log loss, hit) for one game's home-win probability Phi(margin / sigma)."""
    p = min(max(NORMAL.cdf(margin / sigma), PROB_FLOOR), 1 - PROB_FLOOR)
    home_won = 1.0 if actual_margin > 0 else 0.0
    brier = (p - home_won) ** 2
    logloss = -(home_won * math.log(p) + (1 - home_won) * math.log(1 - p))
    hit = 1.0 if (p >= 0.5) == (home_won == 1.0) else 0.0
    return brier, logloss, hit


def summarize(actual_margins, margins, sigma):
    n = len(actual_margins)
    rows = [game_losses(a, m, sigma) for a, m in zip(actual_margins, margins)]
    return {
        "n": n,
        "brier": sum(r[0] for r in rows) / n,
        "logloss": sum(r[1] for r in rows) / n,
        "hit_rate": sum(r[2] for r in rows) / n,
        "margin_mae": sum(abs(a - m) for a, m in zip(actual_margins, margins)) / n,
        "sigma": sigma,
    }


def paired_difference(losses_a, losses_b):
    """Mean of (a - b) and its standard error. Negative = a is better (lower loss)."""
    diffs = [a - b for a, b in zip(losses_a, losses_b)]
    n = len(diffs)
    mean = sum(diffs) / n
    if n < 2:
        return mean, float("nan")
    var = sum((d - mean) ** 2 for d in diffs) / (n - 1)
    return mean, math.sqrt(var / n)


def configs():
    keys = list(GRID)
    seen = set()
    for values in itertools.product(*(GRID[k] for k in keys)):
        cfg = dict(zip(keys, values))
        if cfg["blend"] == 0.0:
            # form-only ignores the ratings knobs: keep one copy per home-court value
            cfg.update(ridge=LIVE["ridge"], half_life=LIVE["half_life"], scale=1.0)
        key = tuple(sorted(cfg.items(), key=lambda kv: kv[0]))
        if key in seen:
            continue
        seen.add(key)
        yield cfg


def label(cfg):
    if cfg["blend"] == 0.0:
        return f"form only, home court {cfg['hc']}"
    return (f"blend {cfg['blend']:.1f} ratings (ridge {cfg['ridge']}, half-life {cfg['half_life']}d, "
            f"scale {cfg['scale']}), home court {cfg['hc']}")


# ---------------------------------------------------------------- the experiment

def run_experiment(games):
    samples = build_samples(games)
    if len(samples) < 60:
        raise NbaDataError(f"only {len(samples)} usable games; need at least 60 for a backtest")
    split = int(len(samples) * TRAIN_FRACTION)
    train, test = samples[:split], samples[split:]

    cache = {}

    def ratings_for(cfg, day):
        key = (cfg["ridge"], cfg["half_life"], day)
        if key not in cache:
            cache[key] = nr.fit_ratings(games, day, ridge=cfg["ridge"], half_life_days=cfg["half_life"],
                                        home_court=cfg["hc"])
        return cache[key]

    def margins_for(cfg, group):
        return [predicted_margin(s, cfg, ratings_for(cfg, s["date"]) if cfg["blend"] else None) for s in group]

    results = []
    for cfg in configs():
        train_margins = margins_for(cfg, train)
        train_actual = [s["actual_margin"] for s in train]
        sigma = pstdev([a - m for a, m in zip(train_actual, train_margins)])
        train_summary = summarize(train_actual, train_margins, sigma)
        test_margins = margins_for(cfg, test)
        test_actual = [s["actual_margin"] for s in test]
        results.append({"cfg": cfg, "label": label(cfg), "train": train_summary,
                        "test": summarize(test_actual, test_margins, sigma),
                        "test_losses": [game_losses(a, m, sigma)[1] for a, m in zip(test_actual, test_margins)]})
        log.debug("backtest_config_done", extra={"ctx": {"label": label(cfg)}})

    live = next(r for r in results if r["cfg"] == LIVE)
    by_train = sorted(results, key=lambda r: r["train"]["logloss"])
    best_overall = by_train[0]
    best_ratings_only = next((r for r in by_train if r["cfg"]["blend"] == 1.0), None)
    best_blend = next((r for r in by_train if 0.0 < r["cfg"]["blend"] < 1.0), None)

    def versus_live(result):
        if result is None:
            return None
        mean, se = paired_difference(result["test_losses"], live["test_losses"])
        return {"label": result["label"], "cfg": result["cfg"], "train": result["train"], "test": result["test"],
                "test_logloss_change_vs_live": mean, "standard_error": se,
                "clearly_better": bool(mean < -1.96 * se) if not math.isnan(se) else False}

    return {
        "games_used": len(samples),
        "train_games": len(train), "test_games": len(test),
        "train_dates": [train[0]["date"].isoformat(), train[-1]["date"].isoformat()],
        "test_dates": [test[0]["date"].isoformat(), test[-1]["date"].isoformat()],
        "coin_flip_logloss": math.log(2),
        "live_model": {"label": live["label"], "train": live["train"], "test": live["test"]},
        "best_overall_on_train": versus_live(best_overall),
        "best_ratings_only_on_train": versus_live(best_ratings_only),
        "best_blend_on_train": versus_live(best_blend),
        "top10_on_train": [versus_live(r) for r in by_train[:10]],
    }


def main():
    api_key = os.environ.get("BALLDONTLIE_API_KEY", "")
    client = BalldontlieClient(api_key)
    today = datetime.date.today()
    raw = client.get_all_pages("/games", {
        "start_date": REGULAR_SEASON_START.isoformat(), "end_date": today.isoformat(), "per_page": 100})
    games = [g for g in (normalize_game(r) for r in raw) if g and g["status"] == "post"]
    log.info("backtest_games_loaded", extra={"ctx": {"finished_games": len(games)}})
    report = run_experiment(games)
    report["generated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(REPORT_PATH, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, default=str)
        handle.write("\n")
    log.info("backtest_report_written", extra={"ctx": {
        "path": REPORT_PATH, "games_used": report["games_used"],
        "live_test_logloss": report["live_model"]["test"]["logloss"],
        "best_test_logloss": report["best_overall_on_train"]["test"]["logloss"]}})


if __name__ == "__main__":
    try:
        main()
    except NbaDataError as exc:
        log.error("backtest_failed", extra={"ctx": {"error": str(exc)}})
        raise SystemExit(1)
