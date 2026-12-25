"""
Builds a big, free archive of finished NBA games from ESPN (this season and last).

WHY: the model could only be judged on ~375 games, so most improvements looked
like "better, but maybe luck". With two seasons (about 2,400 games) we can tell
real gains from noise. The archive also keeps every player's minutes and points
per game, which lets us measure what an absent star is really worth, and each
team's possessions, which lets us build offence / defence / pace ratings.

WHAT IS SAVED (nba_games_archive.json), one entry per finished game:
  id, date, datetime, home_team{id, full_name}, visitor_team{...}   (same shape the
  backtest already uses), home_score, away_score, home_q, away_q,
  season ("2025-26" style), kind ("regular" / "playoffs" / ...),
  players: {"home": [[player_id, minutes, points, rebounds, assists, started], ...], "away": [...]},
  team_totals: {"home": {...possessions inputs...}, "away": {...}}

HOW IT STAYS POLITE AND SAFE
  * Only fetches what it has not got yet; re-reads the last few days in case a game was unfinished.
  * One bad game or day is logged and skipped. A refused connection stops the run (nothing to gain by retrying).
  * Saves to disk every SAVE_EVERY games, so a long run that dies keeps its progress.
  * Everything outside the world (HTTP, clock, sleep) is injectable, so tests need no internet.

Run by .github/workflows/nba-archive.yml (GitHub's machines can reach ESPN; ours cannot).
"""

import datetime
import json
import os
import time

from nba_injuries import EspnClient, InjuryAccessError, InjuryDataError
from structured_logging import get_logger

log = get_logger("nba_archive")

ARCHIVE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "nba_games_archive.json")
SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates={date}"
SUMMARY_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event={event_id}"

# Two seasons. Dates with no games are cheap (one call) and skipped quickly.
SEASON_RANGES = (("2025-10-20", "2026-06-30"), ("2026-10-20", "2027-06-30"))
RECHECK_DAYS = 3
SAVE_EVERY = 100
PAUSE_SECONDS = 0.25
KIND_BY_ESPN_TYPE = {1: "preseason", 2: "regular", 3: "playoffs", 5: "playin"}

# Box-score columns we keep for each team (needed for possessions and pace).
TOTAL_KEYS = ("fieldGoalsMade-fieldGoalsAttempted", "threePointFieldGoalsMade-threePointFieldGoalsAttempted",
              "freeThrowsMade-freeThrowsAttempted", "offensiveRebounds", "turnovers", "points")


class ArchiveError(RuntimeError):
    """The archive could not be built or saved."""


# ---------------------------------------------------------------- pure parsing

def _num(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def season_label(date_iso):
    """'2026-12-24' -> '2026-27'; '2026-03-01' -> '2025-26' (seasons start in October)."""
    year, month = int(date_iso[:4]), int(date_iso[5:7])
    start = year if month >= 8 else year - 1
    return f"{start}-{str(start + 1)[2:]}"


def _competitors(competition):
    home = away = None
    for c in competition.get("competitors") or []:
        team = c.get("team") or {}
        if team.get("id") is None:
            return None
        entry = {"id": int(team["id"]), "name": team.get("displayName") or team.get("name") or team.get("abbreviation"),
                 "score": _num(c.get("score")), "quarters": [_num(q.get("value")) for q in c.get("linescores") or []]}
        if c.get("homeAway") == "home":
            home = entry
        else:
            away = entry
    return (home, away) if home and away else None


def _four_quarters(values):
    """[Q1..Q4] (overtime left out, as in the live data) or None if any quarter is missing."""
    first_four = values[:4]
    return first_four if len(first_four) == 4 and all(q is not None for q in first_four) else None


def parse_scoreboard(body):
    """ESPN scoreboard -> (finished games without box-score details, number skipped)."""
    games, skipped = [], 0
    for event in (body or {}).get("events") or []:
        competition = ((event.get("competitions") or [None])[0]) or {}
        status = (event.get("status") or {}).get("type") or {}
        pair = _competitors(competition)
        if not (status.get("completed") or status.get("state") == "post") or pair is None or not event.get("id"):
            skipped += 1
            continue
        home, away = pair
        if home["score"] is None or away["score"] is None:
            skipped += 1
            continue
        date_text = event.get("date") or ""
        kind = KIND_BY_ESPN_TYPE.get(((event.get("season") or {}).get("type")), "other")
        games.append({
            "id": str(event["id"]),
            "date": None,  # filled by caller with the US game day
            "datetime": date_text,
            "season": None,
            "kind": kind,
            "home_team": {"id": home["id"], "full_name": home["name"]},
            "visitor_team": {"id": away["id"], "full_name": away["name"]},
            "home_score": int(home["score"]), "away_score": int(away["score"]),
            "home_q": _four_quarters(home["quarters"]),
            "away_q": _four_quarters(away["quarters"]),
            "status": "post",
        })
    return games, skipped


def parse_box_details(body, home_id, away_id):
    """
    ESPN game summary -> (players, team_totals), both keyed "home"/"away".
    Players who did not play are left out. Returns None if the layout is unrecognised.
    """
    players, totals = {"home": [], "away": []}, {"home": {}, "away": {}}
    found = 0
    for team_block in ((body or {}).get("boxscore") or {}).get("players") or []:
        team_id = _num(((team_block.get("team") or {}).get("id")))
        side = "home" if team_id == home_id else "away" if team_id == away_id else None
        stats_list = team_block.get("statistics") or []
        if side is None or not stats_list:
            return None
        block = stats_list[0]
        keys = block.get("keys") or []
        if "minutes" not in keys or "points" not in keys:
            return None
        at = {k: i for i, k in enumerate(keys)}
        for entry in block.get("athletes") or []:
            athlete, stats = entry.get("athlete") or {}, entry.get("stats") or []
            minutes = _num(stats[at["minutes"]]) if len(stats) > at["minutes"] else None
            if entry.get("didNotPlay") or athlete.get("id") is None or not minutes or minutes <= 0:
                continue
            def col(name):
                i = at.get(name)
                return _num(stats[i]) if i is not None and i < len(stats) else None
            players[side].append([int(athlete["id"]), minutes, col("points"), col("rebounds"), col("assists"),
                                  1 if entry.get("starter") else 0])
        row = block.get("totals") or []
        totals[side] = {k: row[at[k]] for k in TOTAL_KEYS if k in at and at[k] < len(row)}
        found += 1
    return (players, totals) if found == 2 else None


def us_game_day(datetime_text):
    """ESPN times are UTC; NBA 'game days' follow US Eastern time (UTC-5 in winter, -4 in summer)."""
    stamp = datetime.datetime.fromisoformat(datetime_text.replace("Z", "+00:00"))
    # Fixed 5-hour shift is exact in winter and at most one hour off in summer, never crossing a game day
    # because NBA tip-offs are never between 00:00 and 05:00 Eastern.
    return (stamp - datetime.timedelta(hours=5)).date().isoformat()


def date_range(start, end):
    day, last = datetime.date.fromisoformat(start), datetime.date.fromisoformat(end)
    while day <= last:
        yield day.isoformat()
        day += datetime.timedelta(days=1)


# ---------------------------------------------------------------- storage

def load_archive(path=ARCHIVE_PATH):
    if not os.path.exists(path):
        return {"games": [], "dates_done": []}
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        raise ArchiveError(f"archive file unreadable: {path}") from exc
    if not isinstance(data.get("games"), list):
        raise ArchiveError("archive file has no games list")
    data.setdefault("dates_done", [])
    return data


def save_archive(archive, path=ARCHIVE_PATH):
    archive["games"].sort(key=lambda g: (g["date"], g.get("datetime") or "", g["id"]))
    archive["dates_done"] = sorted(set(archive["dates_done"]))
    archive["updated_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    temp = f"{path}.tmp"
    try:
        with open(temp, "w", encoding="utf-8") as handle:
            json.dump(archive, handle, separators=(",", ":"))
        os.replace(temp, path)  # one-step swap: a crash never leaves a half-written file
    except OSError as exc:
        raise ArchiveError(f"could not save archive to {path}") from exc
    log.info("archive_saved", extra={"ctx": {"games": len(archive["games"]), "path": path}})


# ---------------------------------------------------------------- the run

def build_archive(client, archive, today, ranges=SEASON_RANGES, save=None, sleep=time.sleep):
    """Fetch every missing day up to yesterday (US date). Mutates and returns `archive`."""
    have = {g["id"] for g in archive["games"]}
    done = set(archive["dates_done"])
    yesterday = (datetime.date.fromisoformat(today) - datetime.timedelta(days=1)).isoformat()
    recheck_from = (datetime.date.fromisoformat(today) - datetime.timedelta(days=RECHECK_DAYS)).isoformat()
    since_save = 0
    for start, end in ranges:
        for day in date_range(start, min(end, yesterday)):
            if day in done and day < recheck_from:
                continue
            try:
                board = client.get_json(SCOREBOARD_URL.format(date=day.replace("-", "")))
            except InjuryAccessError:
                raise
            except InjuryDataError as exc:
                log.warning("archive_scoreboard_failed", extra={"ctx": {"date": day, "error": str(exc)}})
                continue
            games, _ = parse_scoreboard(board)
            sleep(PAUSE_SECONDS)
            complete = True
            for game in games:
                if game["id"] in have or game["kind"] == "preseason":
                    continue
                try:
                    body = client.get_json(SUMMARY_URL.format(event_id=game["id"]))
                except InjuryAccessError:
                    raise
                except InjuryDataError as exc:
                    log.warning("archive_boxscore_failed", extra={"ctx": {"game": game["id"], "error": str(exc)}})
                    complete = False
                    continue
                details = parse_box_details(body, game["home_team"]["id"], game["visitor_team"]["id"])
                if details is None:
                    log.warning("archive_boxscore_unrecognised", extra={"ctx": {"game": game["id"]}})
                    complete = False
                    continue
                game["players"], game["team_totals"] = details
                game["date"] = us_game_day(game["datetime"]) if game["datetime"] else day
                game["season"] = season_label(game["date"])
                archive["games"].append(game)
                have.add(game["id"])
                since_save += 1
                sleep(PAUSE_SECONDS)
                if save and since_save >= SAVE_EVERY:
                    save(archive)
                    since_save = 0
            if complete:
                done.add(day)
                archive["dates_done"] = sorted(done)
    log.info("archive_build_done", extra={"ctx": {"games": len(archive["games"])}})
    return archive


def main():
    archive = load_archive()
    today = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
    try:
        build_archive(EspnClient(), archive, today, save=save_archive)
    except InjuryAccessError as exc:
        log.error("archive_refused", extra={"ctx": {"error": str(exc)}})
        save_archive(archive)
        raise SystemExit(1)
    save_archive(archive)


if __name__ == "__main__":
    try:
        main()
    except ArchiveError as exc:
        log.error("archive_failed", extra={"ctx": {"error": str(exc)}})
        raise SystemExit(1)
