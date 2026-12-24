"""
Opponent-adjusted team ratings for the NBA model. Pure functions: numbers in,
numbers out. No network and no files, so every rule can be unit-tested.

THE PROBLEM THIS SOLVES
The live model rates a team by its average point difference over its last 10
games. That ignores WHO the games were against: +8 against weak teams and +8
against strong teams look identical. It also throws away everything older than
10 games.

THE IDEA (a "ridge-regression simple rating system", the standard approach)
Every finished game says:   home margin = home court + rating(home) - rating(away)
We look for the one set of team ratings that explains ALL the season's games
best, with two safeguards:
  * RIDGE: a gentle pull of every rating toward 0 (league average), worth
    `ridge` pretend games. A team with few games is trusted less.
  * RECENCY: older games count less (`half_life_days`), so a team that has
    changed (trade, injury, new coach) is not judged on October forever.
A rating of +4.0 means "about 4 points per game better than an average team,
after adjusting for opponents".

Only games BEFORE `as_of` are used, so the same function works for a live
prediction and for an honest backtest (no peeking at the future).
"""

import datetime

DEFAULT_RIDGE = 10.0          # pretend games of "average" mixed into every team
DEFAULT_HALF_LIFE_DAYS = 45   # a game this many days ago counts half as much
DEFAULT_HOME_COURT = 1.5      # same value as nba_model.HOME_COURT_POINTS
MAX_ITERATIONS = 300
CONVERGED = 1e-7


def _game_date(game):
    try:
        return datetime.date.fromisoformat((game.get("date") or "")[:10])
    except ValueError:
        return None


def usable_games(games, as_of):
    """Finished games strictly before `as_of`, as (date, home_id, away_id, margin) tuples."""
    out = []
    for g in games:
        if g.get("home_score") is None or g.get("away_score") is None:
            continue
        day = _game_date(g)
        if day is None or day >= as_of:
            continue
        out.append((day, g["home_team"]["id"], g["visitor_team"]["id"], g["home_score"] - g["away_score"]))
    return out


def fit_ratings(games, as_of, ridge=DEFAULT_RIDGE, half_life_days=DEFAULT_HALF_LIFE_DAYS,
                home_court=DEFAULT_HOME_COURT):
    """
    Returns {team_id: rating} using only games before `as_of`
    (empty dict if there are no games). half_life_days=None means every game counts equally.

    Method: coordinate descent. Each team's rating is re-solved in turn while the
    others are held fixed; repeating this converges to the best-fit ratings.
    """
    rows = usable_games(games, as_of)
    if not rows:
        return {}

    weighted = []
    for day, home_id, away_id, margin in rows:
        age = (as_of - day).days
        weight = 1.0 if not half_life_days else 0.5 ** (age / half_life_days)
        weighted.append((weight, home_id, away_id, margin - home_court))

    by_team = {}
    for index, (_w, home_id, away_id, _m) in enumerate(weighted):
        by_team.setdefault(home_id, []).append(index)
        by_team.setdefault(away_id, []).append(index)

    rating = {team: 0.0 for team in by_team}
    total_weight = {team: sum(weighted[i][0] for i in idx) for team, idx in by_team.items()}

    for _ in range(MAX_ITERATIONS):
        biggest_move = 0.0
        for team, idx in by_team.items():
            numerator = 0.0
            for i in idx:
                weight, home_id, away_id, adjusted_margin = weighted[i]
                if home_id == team:
                    numerator += weight * (adjusted_margin + rating[away_id])
                else:
                    numerator += weight * (rating[home_id] - adjusted_margin)
            new_value = numerator / (total_weight[team] + ridge)
            biggest_move = max(biggest_move, abs(new_value - rating[team]))
            rating[team] = new_value
        if biggest_move < CONVERGED:
            break

    mean = sum(rating.values()) / len(rating)
    return {team: value - mean for team, value in rating.items()}


def games_played(games, as_of):
    """{team_id: number of finished games before as_of}: lets callers distrust thin ratings."""
    counts = {}
    for _day, home_id, away_id, _m in usable_games(games, as_of):
        counts[home_id] = counts.get(home_id, 0) + 1
        counts[away_id] = counts.get(away_id, 0) + 1
    return counts


def rating_margin(ratings, home_id, away_id, home_court=DEFAULT_HOME_COURT):
    """Predicted home margin from ratings alone, or None if either team has no rating."""
    if home_id not in ratings or away_id not in ratings:
        return None
    return home_court + ratings[home_id] - ratings[away_id]
