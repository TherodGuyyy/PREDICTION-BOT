"""
NBA injuries, from ESPN's free public feed (no key, no cost).

WHY THIS EXISTS
The game model only sees team results. It is blind to WHO is playing, while
the bookmaker is not. When a star is missing, the model's number is stale and
the bookmaker's is better informed, so a "value tip" there is usually a trap.

WHAT IT DOES
  1. Downloads ESPN's injury list (every team, each player's status).
  2. For injured players on the teams playing today, downloads that player's
     game log to learn how important he is (minutes and points over his last
     10 games) and WHEN he last played.
  3. Marks a player as "key" only if the loss is NEW and BIG:
       * newly out    - played in the last LONG_TERM_DAYS days, 24+ minutes a game
       * star doubtful - "Day-To-Day", played recently, 28+ minutes a game
     A star who has been out for two months is NOT new: the team's recent
     results and the bookmaker's price already reflect his absence.
  4. Lets the runner stand down (no tips) on games with a key absence, and
     records every injury in the prediction ledger so a later study can measure
     how many points each kind of absence is really worth.

Everything outside the world (HTTP, sleeping) is injectable so tests need no internet.

Verified ESPN shapes (GitHub Actions probe, 2026-12-24):
  injuries:  {"injuries": [ {"id", "displayName", "injuries": [ {"status": "Out"|"Day-To-Day",
              "details": {"returnDate", "detail", ...}, "athlete": {"id", "displayName",
              "position": {"abbreviation"}, ...}} ]} ]}
  game log:  {"labels": ["MIN", ..., "PTS"], "events": {eventId: {"gameDate"}},
              "seasonTypes": [ {"displayName", "categories": [ {"events": [ {"eventId", "stats": [...]} ]} ]} ]}
"""

import datetime
import time

import requests

from nba_odds_fetcher import names_match
from structured_logging import get_logger

log = get_logger("nba_injuries")

ESPN_INJURIES_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries"
ESPN_GAMELOG_URL = "https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba/athletes/{athlete_id}/gamelog"

KEY_PLAYER_MINUTES = 24.0     # a rotation player whose loss moves a game
STAR_MINUTES = 28.0           # a star whose "day-to-day" status makes the game unpredictable
LONG_TERM_DAYS = 10           # not played for longer than this = absence is old news
RECENT_GAMES = 10
MAX_GAMELOG_CALLS = 40        # safety cap per run
TIMEOUT_SECONDS = 20
MAX_ATTEMPTS = 4
BASE_DELAY_SECONDS = 1.0
PAUSE_BETWEEN_CALLS = 0.3
LOAD_MIN_MINUTES = 18.0       # "regular" rotation player (same definition as nba_research.py)
LOAD_MIN_GAMES = 5
LOAD_RECENT_DAYS = 21         # played within ~10 team games ago; longer-gone players are already in form/ratings
DAY_TO_DAY_WEIGHT = 0.5       # a day-to-day player is about as likely to play as not
RETRY_STATUSES = (429, 500, 502, 503, 504)

STATUS_WORDS = {"out": "out", "day-to-day": "day_to_day"}


class InjuryDataError(RuntimeError):
    """The injury feed could not be read (network, bad status, bad JSON)."""


class InjuryAccessError(InjuryDataError):
    """ESPN refused us (401/403). Retrying will not help."""


# ---------------------------------------------------------------- HTTP

class EspnClient:
    """GET JSON with exponential backoff (1s, 2s, 4s...). Session and sleep are injectable."""

    def __init__(self, session=None, sleep=time.sleep):
        self._session = session or requests.Session()
        self._sleep = sleep

    def get_json(self, url):
        last_problem = "no attempt made"
        for attempt in range(MAX_ATTEMPTS):
            try:
                response = self._session.get(url, timeout=TIMEOUT_SECONDS,
                                             headers={"Accept": "application/json"})
            except (requests.Timeout, requests.ConnectionError) as exc:
                last_problem = f"{type(exc).__name__}"
            else:
                if response.status_code in (401, 403):
                    raise InjuryAccessError(f"ESPN refused {url} (HTTP {response.status_code})")
                if response.status_code in RETRY_STATUSES:
                    last_problem = f"HTTP {response.status_code}"
                elif response.status_code != 200:
                    raise InjuryDataError(f"ESPN answered HTTP {response.status_code} for {url}")
                else:
                    try:
                        return response.json()
                    except ValueError as exc:
                        raise InjuryDataError(f"ESPN sent invalid JSON for {url}") from exc
            if attempt < MAX_ATTEMPTS - 1:
                delay = BASE_DELAY_SECONDS * 2 ** attempt
                log.warning("espn_retry", extra={"ctx": {"url": url, "attempt": attempt + 1,
                                                          "delay_seconds": delay, "problem": last_problem}})
                self._sleep(delay)
        raise InjuryDataError(f"ESPN unreachable after {MAX_ATTEMPTS} attempts ({last_problem}): {url}")


# ---------------------------------------------------------------- parsing (pure)

def parse_injuries(body):
    """ESPN injury list -> flat list of {team_name, athlete_id, name, position, status, detail, return_date}."""
    out, skipped = [], 0
    for team in (body or {}).get("injuries") or []:
        team_name = team.get("displayName")
        for entry in team.get("injuries") or []:
            athlete = entry.get("athlete") or {}
            status = STATUS_WORDS.get((entry.get("status") or "").strip().lower())
            if not team_name or not athlete.get("id") or status is None:
                skipped += 1
                continue
            details = entry.get("details") or {}
            out.append({
                "team_name": team_name,
                "athlete_id": str(athlete["id"]),
                "name": athlete.get("displayName") or "unknown",
                "position": (athlete.get("position") or {}).get("abbreviation"),
                "status": status,
                "detail": details.get("detail") or details.get("type"),
                "return_date": details.get("returnDate"),
            })
    if skipped:
        log.info("espn_injury_entries_skipped", extra={"ctx": {"skipped": skipped, "kept": len(out)}})
    return out


def _number(text):
    try:
        return float(text)
    except (TypeError, ValueError):
        return None


def parse_gamelog_importance(body, last_n=RECENT_GAMES):
    """
    From an ESPN game log: {"games", "mpg", "ppg", "last_played"} over the player's last `last_n`
    regular-season games he actually played, or None if there is nothing usable.
    """
    labels = (body or {}).get("labels") or []
    if "MIN" not in labels or "PTS" not in labels:
        return None
    minutes_at, points_at = labels.index("MIN"), labels.index("PTS")
    dates = (body.get("events") or {})
    rows = []
    for season in body.get("seasonTypes") or []:
        if "regular" not in (season.get("displayName") or "").lower():
            continue
        for category in season.get("categories") or []:
            for event in category.get("events") or []:
                stats = event.get("stats") or []
                if len(stats) <= max(minutes_at, points_at):
                    continue
                minutes, points = _number(stats[minutes_at]), _number(stats[points_at])
                played_on = ((dates.get(event.get("eventId")) or {}).get("gameDate") or "")[:10]
                if minutes is None or points is None or minutes <= 0 or not played_on:
                    continue
                rows.append((played_on, minutes, points))
    if not rows:
        return None
    rows.sort(reverse=True)
    recent = rows[:last_n]
    return {
        "games": len(recent),
        "mpg": round(sum(r[1] for r in recent) / len(recent), 1),
        "ppg": round(sum(r[2] for r in recent) / len(recent), 1),
        "last_played": recent[0][0],
    }


def is_key_absence(entry, importance, today):
    """New and big: see the module docstring. Unknown importance is never treated as key."""
    if not importance:
        return False
    days_away = (today - datetime.date.fromisoformat(importance["last_played"])).days
    if days_away > LONG_TERM_DAYS:
        return False
    if entry["status"] == "out":
        return importance["mpg"] >= KEY_PLAYER_MINUTES
    if entry["status"] == "day_to_day":
        return importance["mpg"] >= STAR_MINUTES
    return False


def absence_load(entries, today):
    """
    Points per game of the regular rotation players who are (probably) missing: his points per
    game if "Out", half of it if "Day-To-Day". Players gone for weeks are not counted (their loss
    is already in the team's recent results). This is the number the margin model uses.
    """
    load = 0.0
    for entry in entries:
        importance = entry.get("importance")
        if not importance or importance["games"] < LOAD_MIN_GAMES or importance["mpg"] < LOAD_MIN_MINUTES:
            continue
        days_away = (today - datetime.date.fromisoformat(importance["last_played"])).days
        if days_away > LOAD_RECENT_DAYS:
            continue
        weight = 1.0 if entry["status"] == "out" else DAY_TO_DAY_WEIGHT if entry["status"] == "day_to_day" else 0.0
        load += weight * importance["ppg"]
    return round(load, 1)


# ---------------------------------------------------------------- the report

class InjuryReport:
    def __init__(self, entries, today):
        self._entries = entries      # each: parse_injuries() fields + "importance" + "key"
        self.today = today

    def for_team(self, team_name):
        return [e for e in self._entries if names_match(e["team_name"], team_name)]

    def game_view(self, home_name, away_name):
        """
        Compact, JSON-friendly injuries for both teams (this is what the ledger stores), plus
        `stand_down`: plain-English reasons, non-empty when the runner should give no tips.
        """
        def compact(entries):
            return [{"name": e["name"], "status": e["status"], "position": e["position"],
                     "mpg": (e["importance"] or {}).get("mpg"), "ppg": (e["importance"] or {}).get("ppg"),
                     "last_played": (e["importance"] or {}).get("last_played"), "key": e["key"]}
                    for e in entries]

        view = {"checked": True, "home": compact(self.for_team(home_name)),
                "away": compact(self.for_team(away_name)), "stand_down": [],
                "home_load": absence_load(self.for_team(home_name), self.today),
                "away_load": absence_load(self.for_team(away_name), self.today)}
        for side, team in (("home", home_name), ("away", away_name)):
            for player in view[side]:
                if player["key"]:
                    word = "out" if player["status"] == "out" else "day-to-day"
                    view["stand_down"].append(f"{player['name']} ({team}) {word}, ~{player['mpg']:.0f} min")
        return view


def build_report(client, team_names, today, sleep=time.sleep):
    """Downloads the injury list, then game logs only for relevant players on teams playing today."""
    entries = parse_injuries(client.get_json(ESPN_INJURIES_URL))
    playing = [e for e in entries if any(names_match(e["team_name"], t) for t in team_names)]
    calls = 0
    for entry in playing:
        entry["importance"], entry["key"] = None, False
        if calls >= MAX_GAMELOG_CALLS:
            log.warning("espn_gamelog_cap_hit", extra={"ctx": {"cap": MAX_GAMELOG_CALLS}})
            continue
        calls += 1
        try:
            entry["importance"] = parse_gamelog_importance(
                client.get_json(ESPN_GAMELOG_URL.format(athlete_id=entry["athlete_id"])))
        except InjuryDataError as exc:
            log.warning("espn_gamelog_unavailable", extra={"ctx": {
                "athlete_id": entry["athlete_id"], "error": str(exc)}})
        entry["key"] = is_key_absence(entry, entry["importance"], today)
        sleep(PAUSE_BETWEEN_CALLS)
    log.info("espn_injury_report_built", extra={"ctx": {
        "injured_listed": len(entries), "on_teams_playing": len(playing),
        "key_absences": sum(1 for e in playing if e["key"]), "gamelog_calls": calls}})
    return InjuryReport(playing, today)


def get_injury_report(team_names, today):
    """Default entry point used by the runner."""
    return build_report(EspnClient(), team_names, today)
