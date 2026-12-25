"""Tests for the ESPN archive builder. No internet: a fake client returns canned ESPN-shaped JSON."""

import json

import pytest

import nba_archive as na
from nba_injuries import InjuryAccessError, InjuryDataError

KEYS = ["minutes", "points", "fieldGoalsMade-fieldGoalsAttempted",
        "threePointFieldGoalsMade-threePointFieldGoalsAttempted", "freeThrowsMade-freeThrowsAttempted",
        "rebounds", "assists", "turnovers", "steals", "blocks", "offensiveRebounds", "defensiveRebounds",
        "fouls", "plusMinus"]


def event(eid, date="2026-12-23T20:00Z", done=True):
    return {"id": eid, "date": date, "season": {"type": 2},
            "status": {"type": {"completed": done, "state": "post" if done else "pre"}},
            "competitions": [{"competitors": [
                {"homeAway": "home", "score": "110", "linescores": [{"value": 30}, {"value": 25}, {"value": 28}, {"value": 27}, {"value": 5}], "team": {"id": "13", "displayName": "Los Angeles Lakers"}},
                {"homeAway": "away", "score": "104", "linescores": [{"value": 20}], "team": {"id": "2", "displayName": "Boston Celtics"}}]}]}


def player(pid, minutes, points, dnp=False):
    stats = [str(minutes), str(points), "5-10", "2-4", "3-4", "6", "5", "2", "1", "0", "1", "5", "2", "3"]
    return {"athlete": {"id": str(pid)}, "starter": pid == 1, "didNotPlay": dnp, "stats": [] if dnp else stats}


def summary():
    def team(tid, athletes):
        return {"team": {"id": tid}, "statistics": [{"keys": KEYS, "athletes": athletes,
                "totals": ["240", "110", "40-85", "12-30", "18-22", "45", "25", "12", "7", "5", "10", "35", "18", "5"]}]}
    return {"boxscore": {"players": [team("13", [player(1, 36, 30), player(2, 0, 0, dnp=True)]), team("2", [player(3, 30, 20)])]}}


class FakeClient:
    def __init__(self, boards, fail_summary=False, refuse=False):
        self.boards, self.fail_summary, self.refuse, self.calls = boards, fail_summary, refuse, []

    def get_json(self, url):
        self.calls.append(url)
        if self.refuse:
            raise InjuryAccessError("blocked")
        if "summary" in url:
            if self.fail_summary:
                raise InjuryDataError("boom")
            return summary()
        for date, body in self.boards.items():
            if date in url:
                return body
        return {"events": []}


def test_parse_scoreboard_keeps_finished_only():
    games, skipped = na.parse_scoreboard({"events": [event("1"), event("2", done=False)]})
    assert [g["id"] for g in games] == ["1"] and skipped == 1
    assert games[0]["home_score"] == 110 and games[0]["home_q"] == [30, 25, 28, 27] and games[0]["away_q"] is None and games[0]["kind"] == "regular"


def test_parse_box_details_skips_dnp_and_reads_totals():
    players, totals = na.parse_box_details(summary(), 13, 2)
    assert players["home"] == [[1, 36.0, 30.0, 6.0, 5.0, 1]]
    assert players["away"][0][0] == 3
    assert totals["home"]["offensiveRebounds"] == "10"
    assert totals["home"]["fieldGoalsMade-fieldGoalsAttempted"] == "40-85"


def test_parse_box_details_rejects_unknown_layout():
    assert na.parse_box_details({"boxscore": {"players": []}}, 13, 2) is None


def test_game_day_and_season():
    assert na.us_game_day("2026-12-24T01:00Z") == "2026-12-23"
    assert na.season_label("2026-12-24") == "2026-27" and na.season_label("2026-03-01") == "2025-26"


def test_build_archive_adds_game_and_is_incremental():
    client = FakeClient({"20261223": {"events": [event("1")]}})
    archive = {"games": [], "dates_done": []}
    ranges = (("2026-12-22", "2026-12-24"),)
    na.build_archive(client, archive, "2026-12-25", ranges=ranges, sleep=lambda s: None)
    assert len(archive["games"]) == 1
    game = archive["games"][0]
    assert game["date"] == "2026-12-23" and game["season"] == "2026-27" and "players" in game
    first_calls = len(client.calls)
    na.build_archive(client, archive, "2026-12-25", ranges=ranges, sleep=lambda s: None)
    assert len(archive["games"]) == 1                      # no duplicate
    assert not any("summary" in c for c in client.calls[first_calls:])  # no box-score refetch


def test_failed_boxscore_is_skipped_and_retried_later():
    client = FakeClient({"20261223": {"events": [event("1")]}}, fail_summary=True)
    archive = {"games": [], "dates_done": []}
    na.build_archive(client, archive, "2026-12-25", ranges=(("2026-12-23", "2026-12-23"),), sleep=lambda s: None)
    assert archive["games"] == [] and "2026-12-23" not in archive["dates_done"]


def test_refusal_stops_the_run():
    with pytest.raises(InjuryAccessError):
        na.build_archive(FakeClient({}, refuse=True), {"games": [], "dates_done": []}, "2026-12-25",
                         ranges=(("2026-12-23", "2026-12-23"),), sleep=lambda s: None)


def test_save_and_load_round_trip(tmp_path):
    path = str(tmp_path / "a.json")
    na.save_archive({"games": [{"id": "1", "date": "2026-12-23"}], "dates_done": ["2026-12-23"]}, path)
    assert na.load_archive(path)["games"][0]["id"] == "1"
    assert na.load_archive(str(tmp_path / "missing.json")) == {"games": [], "dates_done": []}


def test_corrupt_archive_is_a_clear_error(tmp_path):
    path = tmp_path / "bad.json"
    path.write_text("{nope")
    with pytest.raises(na.ArchiveError):
        na.load_archive(str(path))
