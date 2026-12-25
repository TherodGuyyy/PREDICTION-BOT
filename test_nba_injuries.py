"""Tests for nba_injuries (parsing, importance, 'new and big' rule, retries) and its use in the runner and digest."""
import datetime

import pytest
import requests

import nba_injuries as ni
import nba_model as nm
import nba_runner as nr
import test_nba as base

TODAY = datetime.date(2026, 12, 24)


# ---------------------------------------------------------------- fixtures shaped like ESPN's real answers

def injury_body(*teams):
    return {"injuries": [{"id": str(i), "displayName": name, "injuries": [
        {"status": status, "details": {"returnDate": "2026-12-30", "detail": "Knee", "type": "Knee"},
         "athlete": {"id": athlete_id, "displayName": player, "position": {"abbreviation": "G"}}}
        for athlete_id, player, status in players]} for i, (name, players) in enumerate(teams, 1)]}


def gamelog(*games):
    """games: (event_id, date, minutes, points)"""
    return {"labels": ["MIN", "FG", "FG%", "3PT", "3P%", "FT", "FT%", "REB", "AST", "BLK", "STL", "PF", "TO", "PTS"],
            "events": {eid: {"gameDate": f"{day}T00:30Z"} for eid, day, _m, _p in games},
            "seasonTypes": [{"displayName": "2026-27 Regular Season", "categories": [
                {"events": [{"eventId": eid, "stats": [str(m)] + ["x"] * 12 + [str(p)]}
                            for eid, _d, m, p in games]}]},
                {"displayName": "2025-26 Postseason", "categories": [{"events": [
                    {"eventId": "old", "stats": ["40"] + ["x"] * 12 + ["50"]}]}]}]}


class FakeClient:
    def __init__(self, injuries, logs, broken=()):
        self.injuries, self.logs, self.broken, self.calls = injuries, logs, set(broken), []

    def get_json(self, url):
        self.calls.append(url)
        if url == ni.ESPN_INJURIES_URL:
            return self.injuries
        athlete = url.split("/athletes/")[1].split("/")[0]
        if athlete in self.broken:
            raise ni.InjuryDataError("gamelog down")
        return self.logs[athlete]


# ---------------------------------------------------------------- parsing

def test_parse_injuries_keeps_known_statuses_and_skips_the_rest():
    body = injury_body(("Boston Celtics", [("1", "A Star", "Out"), ("2", "B Guard", "Day-To-Day"),
                                          ("3", "C Odd", "Suspension")]))
    entries = ni.parse_injuries(body)
    assert [(e["name"], e["status"]) for e in entries] == [("A Star", "out"), ("B Guard", "day_to_day")]
    assert entries[0]["team_name"] == "Boston Celtics" and entries[0]["return_date"] == "2026-12-30"
    assert ni.parse_injuries(None) == [] and ni.parse_injuries({"injuries": [{"injuries": [{}]}]}) == []


def test_gamelog_importance_uses_regular_season_recent_games_he_played():
    body = gamelog(("1", "2026-12-01", 30, 20), ("2", "2026-12-03", 34, 30), ("3", "2026-12-05", 0, 0),
                   ("4", "2026-12-07", 32, 25))
    imp = ni.parse_gamelog_importance(body, last_n=2)
    assert imp == {"games": 2, "mpg": 33.0, "ppg": 27.5, "last_played": "2026-12-07"}
    assert ni.parse_gamelog_importance(body)["games"] == 3          # the DNP (0 minutes) is ignored
    assert ni.parse_gamelog_importance({"labels": ["X"]}) is None
    assert ni.parse_gamelog_importance(gamelog()) is None


# ---------------------------------------------------------------- the 'new and big' rule

@pytest.mark.parametrize("status,mpg,last_played,expected", [
    ("out", 31.0, "2026-12-20", True),          # new, big
    ("out", 31.0, "2026-10-30", False),         # out for two months: already priced in
    ("out", 18.0, "2026-12-22", False),         # bench player
    ("day_to_day", 33.0, "2026-12-23", True),   # star of uncertain status
    ("day_to_day", 25.0, "2026-12-23", False),  # rotation player day-to-day: not worth standing down
])
def test_key_absence_rule(status, mpg, last_played, expected):
    entry = {"status": status}
    importance = {"mpg": mpg, "last_played": last_played, "ppg": 15.0, "games": 10}
    assert ni.is_key_absence(entry, importance, TODAY) is expected


def test_unknown_importance_is_never_key():
    assert ni.is_key_absence({"status": "out"}, None, TODAY) is False


# ---------------------------------------------------------------- building the report

def build(client):
    return ni.build_report(client, {"Boston Celtics", "LA Clippers"}, TODAY, sleep=lambda s: None)


def test_report_only_fetches_logs_for_teams_playing_and_flags_key_players():
    injuries = injury_body(
        ("Boston Celtics", [("1", "New Star", "Out"), ("2", "Old Injury", "Out")]),
        ("Los Angeles Clippers", [("3", "Bench Guy", "Day-To-Day")]),
        ("Denver Nuggets", [("4", "Not Playing Today", "Out")]),
    )
    logs = {"1": gamelog(("a", "2026-12-20", 34, 28)), "2": gamelog(("b", "2026-10-25", 33, 22)),
            "3": gamelog(("c", "2026-12-22", 12, 4))}
    client = FakeClient(injuries, logs)
    report = build(client)
    assert len(client.calls) == 4                       # injury list + 3 logs (Denver is not playing)
    view = report.game_view("Boston Celtics", "LA Clippers")
    assert view["checked"] is True
    assert [p["name"] for p in view["home"] if p["key"]] == ["New Star"]
    assert view["away"][0]["key"] is False
    assert len(view["stand_down"]) == 1 and "New Star" in view["stand_down"][0]


def test_one_broken_game_log_does_not_break_the_report():
    injuries = injury_body(("Boston Celtics", [("1", "A", "Out"), ("2", "B", "Out")]))
    logs = {"2": gamelog(("b", "2026-12-21", 30, 20))}
    view = build(FakeClient(injuries, logs, broken={"1"})).game_view("Boston Celtics", "LA Clippers")
    by_name = {p["name"]: p for p in view["home"]}
    assert by_name["A"]["key"] is False and by_name["A"]["mpg"] is None
    assert by_name["B"]["key"] is True


# ---------------------------------------------------------------- HTTP client

class Reply:
    def __init__(self, status, payload=None, bad_json=False):
        self.status_code, self._payload, self._bad = status, payload, bad_json

    def json(self):
        if self._bad:
            raise ValueError("not json")
        return self._payload


class Session:
    def __init__(self, *outcomes):
        self.outcomes, self.calls = list(outcomes), 0

    def get(self, url, timeout, headers):
        self.calls += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def test_client_retries_with_growing_waits_then_succeeds():
    waits = []
    session = Session(requests.ConnectionError("x"), Reply(503), requests.Timeout("t"), Reply(200, {"ok": 1}))
    assert ni.EspnClient(session, sleep=waits.append).get_json("u") == {"ok": 1}
    assert waits == [1.0, 2.0, 4.0]


def test_client_gives_up_after_the_attempt_limit():
    session = Session(*[Reply(500)] * ni.MAX_ATTEMPTS)
    with pytest.raises(ni.InjuryDataError):
        ni.EspnClient(session, sleep=lambda s: None).get_json("u")
    assert session.calls == ni.MAX_ATTEMPTS


def test_client_does_not_retry_refusals_or_bad_json():
    refused = Session(Reply(403))
    with pytest.raises(ni.InjuryAccessError):
        ni.EspnClient(refused, sleep=lambda s: None).get_json("u")
    assert refused.calls == 1
    with pytest.raises(ni.InjuryDataError):
        ni.EspnClient(Session(Reply(200, bad_json=True)), sleep=lambda s: None).get_json("u")
    with pytest.raises(ni.InjuryDataError):
        ni.EspnClient(Session(Reply(404)), sleep=lambda s: None).get_json("u")


# ---------------------------------------------------------------- runner and digest

@pytest.fixture(autouse=True)
def moneyline_tips_on(monkeypatch):
    """Moneyline tips are paused in production; these flow tests just need SOME tip to exist or not."""
    monkeypatch.setattr(nm, "MONEYLINE_TIPS_ENABLED", True)


def runner_deps(get_injuries):
    deps = base.deps(markets={"full": base.FULL_MARKET})
    deps["get_injuries"] = get_injuries
    return deps


class StarOut:
    def game_view(self, home, away):
        return {"checked": True, "away": [], "stand_down": ["Big Star (Home Hawks) out, ~33 min"],
                "home": [{"name": "Big Star", "status": "out", "position": "G", "mpg": 33.0, "ppg": 27.0,
                          "last_played": "2026-12-20", "key": True}]}


class AllHealthy:
    def game_view(self, home, away):
        return {"checked": True, "home": [], "away": [], "stand_down": []}


def test_runner_skips_tips_but_keeps_the_prediction_when_a_key_player_is_out():
    tips, preds = nr.run_nba("2026-11-11", runner_deps(lambda names, today: StarOut()))
    assert tips == [] and len(preds) == 1
    assert preds[0]["inputs"]["injuries"]["home"][0]["name"] == "Big Star"
    assert "Injury watch: Big Star (out)" in nm.format_digest(preds, "2026-11-11")[0]


def test_runner_still_gives_tips_when_everyone_is_healthy():
    tips, preds = nr.run_nba("2026-11-11", runner_deps(lambda names, today: AllHealthy()))
    assert tips and preds[0]["inputs"]["injuries"]["checked"] is True
    assert "Injury watch" not in nm.format_digest(preds, "2026-11-11")[0]


def test_runner_carries_on_when_the_injury_feed_is_down():
    def down(names, today):
        raise ni.InjuryDataError("ESPN unreachable")
    tips, preds = nr.run_nba("2026-11-11", runner_deps(down))
    assert tips and preds[0]["inputs"]["injuries"] == {"checked": False, "home": [], "away": [], "stand_down": []}


# ---------------------------------------------------------------- absence load (feeds the margin model)

def test_absence_load_counts_recent_regulars_by_status():
    today = datetime.date(2026, 12, 24)
    def entry(status, ppg, mpg=30.0, games=10, last="2026-12-20"):
        return {"status": status, "importance": {"games": games, "mpg": mpg, "ppg": ppg, "last_played": last}}
    entries = [entry("out", 25.0), entry("day_to_day", 10.0), entry("out", 8.0, mpg=12.0),
               entry("out", 20.0, last="2026-10-01"), entry("out", 20.0, games=2), {"status": "out", "importance": None}]
    assert ni.absence_load(entries, today) == 30.0     # 25 + 0.5*10; bench, long-gone, thin-sample, unknown ignored
