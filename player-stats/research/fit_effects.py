"""
Fits how much a teammate's absence and a weak opponent defence move a player's numbers.
Run from the repo root:  python3 -I player-stats/research/fit_effects.py
Uses nba_games_archive.json. Model for each stat:  actual = proj * (1 + c + b_load * absentPPG + b_def * relDefence)
 absentPPG   = points per game of teammates' absent regular players (same definition as the live bot)
 relDefence  = (opponent points allowed over last 10 games - league average so far) / league average
Fitted on the first 60% of player-games, checked on the last 40%.
"""
import collections, datetime, json, os, statistics as st, sys
import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
sys.path.insert(0, ROOT)
from nba_research import team_absence_load  # noqa: E402

archive = json.load(open(os.path.join(ROOT, "nba_games_archive.json")))
games = sorted((g for g in archive["games"] if g["kind"] != "preseason" and g.get("players")), key=lambda g: (g["date"], g["id"]))
HL = 6
rows, by_season = [], collections.defaultdict(list)
for g in games:
    by_season[g["season"]].append(g)
for season, gs in by_season.items():
    pl, hist, allowed, league = collections.defaultdict(list), collections.defaultdict(list), collections.defaultdict(list), []
    for g in gs:
        for side, tid, oid, opp_pts in (("home", g["home_team"]["id"], g["visitor_team"]["id"], g["away_score"]), ("away", g["visitor_team"]["id"], g["home_team"]["id"], g["home_score"])):
            roster = g["players"][side]
            load, _ = team_absence_load(hist[tid], roster)
            lg = st.mean(league) if len(league) > 100 else None
            reldef = (st.mean(allowed[oid][-10:]) - lg) / lg if lg and len(allowed[oid]) >= 5 else None
            for p in roster:
                pid, mn, pts, reb, ast = p[0], p[1], p[2] or 0, p[3] or 0, p[4] or 0
                h = pl[pid]
                if len(h) >= 8 and mn >= 8 and reldef is not None:
                    last = h[-12:]
                    w = np.array([0.5 ** ((len(last) - 1 - i) / HL) for i in range(len(last))]); w /= w.sum()
                    proj = {k: float(sum(wi * x[j] for wi, x in zip(w, last))) for k, j in (("min", 1), ("pts", 2), ("reb", 3), ("ast", 4))}
                    rows.append(dict(date=g["date"], load=load, reldef=reldef, proj=proj, act={"min": mn, "pts": pts, "reb": reb, "ast": ast}))
            for p in roster:
                pl[p[0]].append((g["date"], p[1], p[2] or 0, p[3] or 0, p[4] or 0))
            hist[tid].append(roster); allowed[tid].append(opp_pts); league.append(opp_pts)
rows.sort(key=lambda r: r["date"])
cut = int(len(rows) * 0.6)
train, test = rows[:cut], rows[cut:]
print("player-games", len(rows), "train", len(train), "test", len(test))

def group(r):
    return "role(<10ppg)" if r["proj"]["pts"] < 10 else "mid(10-17)" if r["proj"]["pts"] < 17 else "star(17+)"

def design(rs, stat):
    proj = np.array([r["proj"][stat] for r in rs]); y = np.array([r["act"][stat] for r in rs]) - proj
    X = np.column_stack([proj, proj * np.array([r["load"] for r in rs]), proj * np.array([r["reldef"] for r in rs])])
    return X, y, proj

def fit(rs, stat):
    X, y, _ = design(rs, stat)
    beta, *_ = np.linalg.lstsq(X, y, rcond=None)
    resid = y - X @ beta
    cov = np.linalg.inv(X.T @ X) * (resid @ resid) / (len(y) - 3)
    return beta, np.sqrt(np.diag(cov))

results = {}
for stat in ("pts", "reb", "ast"):
    for grp in ("role(<10ppg)", "mid(10-17)", "star(17+)"):
        tr = [r for r in train if group(r) == grp]; te = [r for r in test if group(r) == grp]
        beta, se = fit(tr, stat)
        Xt, yt, _ = design(te, stat)
        base_mae = float(np.mean(np.abs(yt - Xt[:, :1] @ [beta[0]])))
        new_mae = float(np.mean(np.abs(yt - Xt @ beta)))
        results[(stat, grp)] = (beta, se)
        print(f"{stat:3s} {grp:13s} n={len(tr):5d}  per absent ppg {beta[1]*100:+.2f}% (se {se[1]*100:.2f})  per +10% weaker defence {beta[2]*0.1*100:+.2f}% (se {se[2]*10:.2f})  test MAE {base_mae:.3f} -> {new_mae:.3f}")

print("\nminutes (additive): minutes gained per absent teammate ppg")
for grp in ("role(<10ppg)", "mid(10-17)", "star(17+)"):
    tr = [r for r in train if group(r) == grp]
    X = np.column_stack([np.ones(len(tr)), [r["load"] for r in tr]]); y = np.array([r["act"]["min"] - r["proj"]["min"] for r in tr])
    b, *_ = np.linalg.lstsq(X, y, rcond=None)
    print(f"{grp:13s} {b[1]:+.3f} min per absent ppg  (20 ppg out = {b[1]*20:+.1f} min)")
json.dump({f"{k[0]}|{k[1]}": {"per_absent_ppg": float(v[0][1]), "per_unit_reldef": float(v[0][2]), "se_load": float(v[1][1]), "se_def": float(v[1][2])} for k, v in results.items()}, open(os.path.join(ROOT, "player-stats", "research", "effects.json"), "w"), indent=1)
