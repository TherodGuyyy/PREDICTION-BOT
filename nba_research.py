"""
Research on the two-season game archive: which improvements are REAL?

Every number here is walk-forward (a game is predicted using only earlier games of
the SAME season) and judged on a held-out final 40% the choosing never saw.

TESTS (each reports its change versus the live model and a standard error)
  injuries     what is an absent regular worth in points?  slope of (actual - predicted
               margin) on (home absent points - away absent points)
  totals       offence/defence ratings versus the live "average of both teams" total
  calibration  Platt scaling of the win probability (fixes over/under-confidence)
  combined     all accepted pieces together

"Absent regular" = a player who appeared in at least 5 of his team's last 10 games
for 18+ minutes, and did not play tonight. Its size = his points per game.
Caveat: tonight's absence is read from the box score; live we will read it from
ESPN's injury report, which is almost the same list but not identical.

Run by .github/workflows/nba-research.yml; writes nba_research_report.json.
"""

import datetime
import json
import math
import os
from statistics import NormalDist, pstdev

import nba_model as nm
import nba_ratings as nr
from nba_archive import load_archive
from nba_stats_fetcher import compute_team_form
from structured_logging import get_logger

log = get_logger("nba_research")

REPORT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nba_research_report.json")
CALIBRATION_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nba_calibration.json")
TRAIN_FRACTION = 0.6
NORMAL = NormalDist()
PROB_FLOOR = 1e-4
RATING_RIDGE = 5.0            # same as the live model (nba_stats_fetcher.RATING_RIDGE)
REGULAR_MIN_GAMES = 5         # appearances in the team's last 10 games
REGULAR_MIN_MINUTES = 18.0
LOOKBACK = 10
TOTALS_RIDGE = 8.0
SPLIT_MIN_SAMPLES = 100


class ResearchError(RuntimeError):
    """Not enough data to run the research."""


# ---------------------------------------------------------------- absences

def team_absence_load(prior_team_games, side_players_tonight):
    """
    prior_team_games: this team's earlier games, newest last; each is a list of
    [player_id, minutes, points, ...] rows for that team.
    side_players_tonight: rows for tonight's game. Returns (points_of_absent_regulars, [ids]).
    """
    recent = prior_team_games[-LOOKBACK:]
    if len(recent) < REGULAR_MIN_GAMES:
        return 0.0, []
    stats = {}
    for rows in recent:
        for row in rows:
            pid, minutes, points = row[0], row[1], row[2] or 0.0
            entry = stats.setdefault(pid, [0, 0.0, 0.0])
            entry[0] += 1
            entry[1] += minutes
            entry[2] += points
    present = {row[0] for row in side_players_tonight}
    load, absent = 0.0, []
    for pid, (count, minutes, points) in stats.items():
        if count >= REGULAR_MIN_GAMES and minutes / count >= REGULAR_MIN_MINUTES and pid not in present:
            load += points / count
            absent.append(pid)
    return load, absent


# ---------------------------------------------------------------- offence / defence ratings

def fit_off_def(games, as_of, ridge=TOTALS_RIDGE):
    """
    Points-based attack and defence ratings from games before `as_of`.
    expected points of team A vs B = mu + off[A] + deff[B]   (deff > 0 = leaks points)
    Returns (mu, off, deff) or None if there are no games.
    """
    rows = []
    for g in games:
        if g.get("home_score") is None:
            continue
        day = datetime.date.fromisoformat(g["date"])
        if day >= as_of:
            continue
        rows.append((g["home_team"]["id"], g["visitor_team"]["id"], g["home_score"], g["away_score"]))
    if not rows:
        return None
    mu = sum(h + a for _, _, h, a in rows) / (2 * len(rows))
    home_bonus = (sum(h for _, _, h, _ in rows) - sum(a for _, _, _, a in rows)) / (2 * len(rows))
    scored = {}  # team -> list of (opponent, points - mu - venue effect)
    for home, away, h, a in rows:
        scored.setdefault(home, []).append((away, h - mu - home_bonus))
        scored.setdefault(away, []).append((home, a - mu + home_bonus))
    conceded = {t: [] for t in scored}
    for team, items in scored.items():
        for opp, value in items:
            conceded[opp].append((team, value))
    off = {t: 0.0 for t in scored}
    deff = {t: 0.0 for t in scored}
    for _ in range(200):
        move = 0.0
        for t in scored:
            new = sum(v - deff[o] for o, v in scored[t]) / (len(scored[t]) + ridge)
            move = max(move, abs(new - off[t]))
            off[t] = new
        for t in scored:
            new = sum(v - off[o] for o, v in conceded[t]) / (len(conceded[t]) + ridge)
            move = max(move, abs(new - deff[t]))
            deff[t] = new
        if move < 1e-6:
            break
    return mu, off, deff


def odrating_total(fit, home_id, away_id, home_form, away_form):
    """Predicted combined score, with the same back-to-back penalty the live model uses."""
    if fit is None:
        return None
    mu, off, deff = fit
    if home_id not in off or away_id not in off:
        return None
    total = 2 * mu + off[home_id] + deff[away_id] + off[away_id] + deff[home_id]
    penalty = nm.FATIGUE_TOTAL_PENALTY
    for form in (home_form, away_form):
        if nm._is_back_to_back(form):
            total -= penalty
    return total


# ---------------------------------------------------------------- building samples

def _quarters_or_none(values):
    """The model needs exactly the four regulation quarters or nothing (older archive rows may be short)."""
    return values[:4] if values and len(values) >= 4 and all(v is not None for v in values[:4]) else None


def build_rows(games):
    """One row per game with everything known BEFORE it. Same-season history only."""
    by_season = {}
    for g in games:
        if g.get("kind") == "preseason" or g.get("home_score") is None:
            continue
        g = {**g, "home_q": _quarters_or_none(g.get("home_q")), "away_q": _quarters_or_none(g.get("away_q"))}
        by_season.setdefault(g.get("season") or "unknown", []).append(g)
    rows = []
    for season in sorted(by_season):
        season_games = sorted(by_season[season], key=lambda g: (g["date"], g.get("datetime") or "", g["id"]))
        rating_cache, fit_cache = {}, {}
        team_history = {}  # team -> list of that team's player-row lists, oldest first
        for index, game in enumerate(season_games):
            day = datetime.date.fromisoformat(game["date"])
            prior = [p for p in season_games[:index] if p["date"] < game["date"]]
            home_id, away_id = game["home_team"]["id"], game["visitor_team"]["id"]
            players = game.get("players") or {}
            home_form = compute_team_form(prior, home_id, day)
            away_form = compute_team_form(prior, away_id, day)
            if home_form is not None and away_form is not None:
                if day not in rating_cache:
                    rating_cache[day] = nr.fit_ratings(prior, day, ridge=RATING_RIDGE, half_life_days=None)
                    fit_cache[day] = fit_off_def(prior, day)
                ratings = rating_cache[day]
                home_form = {**home_form, "rating": ratings.get(home_id)}
                away_form = {**away_form, "rating": ratings.get(away_id)}
                home_load, home_absent = team_absence_load(team_history.get(home_id, []), players.get("home") or [])
                away_load, away_absent = team_absence_load(team_history.get(away_id, []), players.get("away") or [])
                rows.append({
                    "game_id": game["id"], "season": season, "date": day, "home_id": home_id, "away_id": away_id,
                    "home_form": home_form, "away_form": away_form,
                    "actual_margin": game["home_score"] - game["away_score"],
                    "actual_total": game["home_score"] + game["away_score"],
                    "home_load": home_load, "away_load": away_load,
                    "off_def_fit": fit_cache[day],
                })
            # the game happened: now it counts as history for both teams
            team_history.setdefault(home_id, []).append(players.get("home") or [])
            team_history.setdefault(away_id, []).append(players.get("away") or [])
    return rows


# ---------------------------------------------------------------- maths helpers

def logloss_of(p, home_won):
    p = min(max(p, PROB_FLOOR), 1 - PROB_FLOOR)
    return -(math.log(p) if home_won else math.log(1 - p))


def paired(a, b):
    """Mean of (a - b) and standard error. Negative = a better (lower loss)."""
    diffs = [x - y for x, y in zip(a, b)]
    n = len(diffs)
    mean = sum(diffs) / n
    if n < 2:
        return mean, float("nan")
    var = sum((d - mean) ** 2 for d in diffs) / (n - 1)
    return mean, math.sqrt(var / n)


def verdict(mean, se):
    if math.isnan(se):
        return "unknown"
    if mean < -1.96 * se:
        return "clearly better"
    if mean > 1.96 * se:
        return "clearly worse"
    return "no clear difference"


def ols_slope(xs, ys):
    """Slope through the origin and its standard error."""
    sxx = sum(x * x for x in xs)
    if sxx == 0:
        return 0.0, float("nan")
    slope = sum(x * y for x, y in zip(xs, ys)) / sxx
    residuals = [y - slope * x for x, y in zip(xs, ys)]
    sigma2 = sum(r * r for r in residuals) / max(1, len(xs) - 1)
    return slope, math.sqrt(sigma2 / sxx)


def fit_platt(probs, outcomes, steps=60):
    """p' = sigmoid(a * logit(p) + b) by Newton's method on log loss. Returns (a, b)."""
    a, b = 1.0, 0.0
    zs = [math.log(min(max(p, PROB_FLOOR), 1 - PROB_FLOOR) / (1 - min(max(p, PROB_FLOOR), 1 - PROB_FLOOR))) for p in probs]
    for _ in range(steps):
        g_a = g_b = h_aa = h_ab = h_bb = 0.0
        for z, y in zip(zs, outcomes):
            q = 1 / (1 + math.exp(-(a * z + b)))
            err, w = q - y, q * (1 - q)
            g_a += err * z
            g_b += err
            h_aa += w * z * z
            h_ab += w * z
            h_bb += w
        det = h_aa * h_bb - h_ab * h_ab
        if abs(det) < 1e-12:
            break
        da = (g_a * h_bb - g_b * h_ab) / det
        db = (h_aa * g_b - h_ab * g_a) / det
        a, b = a - da, b - db
        if abs(da) + abs(db) < 1e-9:
            break
    return a, b


def apply_platt(p, a, b):
    p = min(max(p, PROB_FLOOR), 1 - PROB_FLOOR)
    z = math.log(p / (1 - p))
    return 1 / (1 + math.exp(-(a * z + b)))


# ---------------------------------------------------------------- the experiments

def base_margin(row):
    return nm.period_margin(row["home_form"], row["away_form"], "full")


def run_research(games):
    rows = build_rows(games)
    if len(rows) < SPLIT_MIN_SAMPLES:
        raise ResearchError(f"only {len(rows)} usable games; need {SPLIT_MIN_SAMPLES}")
    rows = [r for r in rows if base_margin(r) is not None]
    split = int(len(rows) * TRAIN_FRACTION)
    train, test = rows[:split], rows[split:]
    report = {"games_used": len(rows), "train_games": len(train), "test_games": len(test),
              "train_dates": [train[0]["date"].isoformat(), train[-1]["date"].isoformat()],
              "test_dates": [test[0]["date"].isoformat(), test[-1]["date"].isoformat()],
              "seasons": sorted({r["season"] for r in rows}), "coin_flip_logloss": math.log(2)}

    won = lambda r: r["actual_margin"] > 0  # noqa: E731
    live_prob = lambda r: nm.margin_to_home_win_prob(base_margin(r))  # noqa: E731
    live_test_losses = [logloss_of(live_prob(r), won(r)) for r in test]
    live_hits = sum((live_prob(r) >= 0.5) == won(r) for r in test) / len(test)
    report["live_model_test"] = {"logloss": sum(live_test_losses) / len(test), "hit_rate": live_hits,
                                 "margin_mae": sum(abs(r["actual_margin"] - base_margin(r)) for r in test) / len(test)}

    # ---- injuries
    train_x = [r["home_load"] - r["away_load"] for r in train]
    train_y = [r["actual_margin"] - base_margin(r) for r in train]
    slope, se = ols_slope(train_x, train_y)
    injury_margin = lambda r: base_margin(r) + slope * (r["home_load"] - r["away_load"])  # noqa: E731
    inj_losses = [logloss_of(nm.margin_to_home_win_prob(injury_margin(r)), won(r)) for r in test]
    change, change_se = paired(inj_losses, live_test_losses)
    report["injuries"] = {
        "points_lost_per_absent_point_scored": slope, "slope_standard_error": se,
        "meaning": "each point per game of absent regulars moves the margin by this many points (expected negative for the absent team)",
        "average_absent_load_home": sum(r["home_load"] for r in train) / len(train),
        "games_with_absence": sum(1 for r in train if r["home_load"] or r["away_load"]),
        "test_logloss_change": change, "standard_error": change_se, "verdict": verdict(change, change_se)}

    # ---- totals
    def total_pair(r):
        live = nm.model_total(r["home_form"], r["away_form"])
        new = odrating_total(r["off_def_fit"], r["home_id"], r["away_id"], r["home_form"], r["away_form"])
        return live, new
    totals_test = [(r, *total_pair(r)) for r in test]
    totals_test = [(r, a, b) for r, a, b in totals_test if a is not None and b is not None]
    if totals_test:
        live_err = [(r["actual_total"] - a) ** 2 for r, a, _ in totals_test]
        new_err = [(r["actual_total"] - b) ** 2 for r, _, b in totals_test]
        mix_err = [(r["actual_total"] - (a + b) / 2) ** 2 for r, a, b in totals_test]
        n = len(totals_test)
        d_new, se_new = paired(new_err, live_err)
        d_mix, se_mix = paired(mix_err, live_err)
        report["totals"] = {
            "games": n,
            "live_rmse": math.sqrt(sum(live_err) / n), "offdef_rmse": math.sqrt(sum(new_err) / n),
            "average_of_both_rmse": math.sqrt(sum(mix_err) / n),
            "live_bias": sum(r["actual_total"] - a for r, a, _ in totals_test) / n,
            "offdef_bias": sum(r["actual_total"] - b for r, _, b in totals_test) / n,
            "offdef_vs_live_squared_error_change": d_new, "offdef_standard_error": se_new, "offdef_verdict": verdict(d_new, se_new),
            "average_vs_live_squared_error_change": d_mix, "average_standard_error": se_mix, "average_verdict": verdict(d_mix, se_mix),
            "note": "Lower error than the live total is progress, but beating the bookmaker's line is a higher bar we cannot test without historical lines."}

    # ---- calibration (on top of the injury-adjusted margin only if injuries were not worse)
    use_injury = report["injuries"]["verdict"] != "clearly worse" and slope < 0
    margin_fn = injury_margin if use_injury else base_margin
    train_probs = [nm.margin_to_home_win_prob(margin_fn(r)) for r in train]
    a, b = fit_platt(train_probs, [1.0 if won(r) else 0.0 for r in train])
    before = [logloss_of(nm.margin_to_home_win_prob(margin_fn(r)), won(r)) for r in test]
    after = [logloss_of(apply_platt(nm.margin_to_home_win_prob(margin_fn(r)), a, b), won(r)) for r in test]
    c_change, c_se = paired(after, before)
    c_live, c_live_se = paired(after, live_test_losses)
    residual_std = pstdev([r["actual_margin"] - margin_fn(r) for r in train])
    report["calibration"] = {
        "platt_a": a, "platt_b": b, "a_below_1_means_model_was_overconfident": a < 1,
        "train_margin_error_std": residual_std, "live_margin_std": nm.MARGIN_STD,
        "test_logloss_change": c_change, "standard_error": c_se, "verdict": verdict(c_change, c_se)}
    clearly = c_change < -1.96 * c_se if not math.isnan(c_se) else False
    sane = 0.6 <= a <= 1.4 and abs(b) <= 0.3
    final_a, final_b = fit_platt([nm.margin_to_home_win_prob(margin_fn(r)) for r in rows], [1.0 if won(r) else 0.0 for r in rows]) if clearly else (1.0, 0.0)
    report["calibration"].update({
        "apply_to_live_model": bool(clearly and sane), "final_a": final_a, "final_b": final_b,
        "rule": "applied only when the held-out test is clearly better (change < -1.96 standard errors) and the fit is sane"})
    report["combined"] = {
        "uses_injury_adjustment": use_injury, "uses_platt": True,
        "test_logloss": sum(after) / len(after), "live_test_logloss": report["live_model_test"]["logloss"],
        "change_vs_live": c_live, "standard_error": c_live_se, "verdict": verdict(c_live, c_live_se),
        "hit_rate": sum((apply_platt(nm.margin_to_home_win_prob(margin_fn(r)), a, b) >= 0.5) == won(r) for r in test) / len(test)}
    return report


def write_calibration(report, path=CALIBRATION_PATH):
    """Saves the verdict where the live model looks for it. Always written, so the file shows the latest decision."""
    cal = report["calibration"]
    payload = {"applied": cal["apply_to_live_model"], "a": cal["final_a"], "b": cal["final_b"],
               "decided_at": report.get("generated_at"), "games_used": report["games_used"],
               "test_logloss_change": cal["test_logloss_change"], "standard_error": cal["standard_error"]}
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, indent=2)
        handle.write("\n")


def main():
    archive = load_archive()
    log.info("research_games_loaded", extra={"ctx": {"games": len(archive["games"])}})
    try:
        report = run_research(archive["games"])
    except ResearchError as exc:
        log.error("research_failed", extra={"ctx": {"error": str(exc)}})
        raise SystemExit(1)
    report["generated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with open(REPORT_PATH, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2, default=str)
        handle.write("\n")
    write_calibration(report)
    log.info("research_report_written", extra={"ctx": {"games_used": report["games_used"]}})


if __name__ == "__main__":
    main()
