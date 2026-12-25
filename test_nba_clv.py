"""Closing-line value tests with a fake odds feed."""

import datetime

import pytest

import nba_clv as clv

NOW = datetime.datetime(2026, 12, 25, 22, 0, tzinfo=datetime.timezone.utc)


def tip(**over):
    base = {"id": "t", "kind": "tip", "tip_type": "handicap", "period": "full", "side": "away", "line": 5.5, "odds": 2.0, "sent": True}
    base.update(over)
    return base


def record(calls, start="2026-12-25T22:30:00Z", status="pending"):
    return {"game_id": "1", "home": "Boston Celtics", "away": "Miami Heat", "game_date": "2026-12-25", "matchup": "m",
            "start_time": start, "status": status, "calls": calls}


def test_handicap_same_line_gives_price_clv():
    market = {"spread": [{"side": "away", "line": 5.5, "odds": 1.8}, {"side": "away", "line": 4.5, "odds": 2.1}]}
    result = clv.closing_for_call(tip(), market)
    assert result["price_clv"] == pytest.approx(2.0 / 1.8 - 1, abs=1e-4) and result["line_clv"] == 0.0


def test_handicap_line_moved_gives_line_clv():
    market = {"spread": [{"side": "away", "line": 4.5, "odds": 1.9}, {"side": "away", "line": 3.5, "odds": 1.7}]}
    result = clv.closing_for_call(tip(), market)
    assert result["close_line"] == 4.5 and result["line_clv"] == 1.0 and result["price_clv"] is None


def test_moneyline_and_totals():
    ml = clv.closing_for_call(tip(tip_type="moneyline", side="home", odds=2.2, line=None), {"moneyline": {"home_odds": 2.0, "away_odds": 1.8}})
    assert ml["price_clv"] == pytest.approx(0.1)
    totals = [{"line": 220.5, "over_odds": 1.9, "under_odds": 1.9}, {"line": 222.5, "over_odds": 1.7, "under_odds": 2.2}]
    over = clv.closing_for_call(tip(tip_type="totals", side="over", line=218.5, odds=1.9), {"totals": totals})
    assert over["line_clv"] == 2.0           # we took over 218.5, market closed at 220.5
    under = clv.closing_for_call(tip(tip_type="totals", side="under", line=218.5, odds=1.9), {"totals": totals})
    assert under["line_clv"] == -2.0


def test_missing_market_returns_none():
    assert clv.closing_for_call(tip(), None) is None
    assert clv.closing_for_call(tip(tip_type="mystery"), {"spread": []}) is None


def test_needs_refresh_rules():
    assert clv.needs_refresh(record([tip()]), NOW)
    assert not clv.needs_refresh(record([tip(sent=False)]), NOW)                       # tip was never sent
    assert not clv.needs_refresh(record([tip()], start="2026-12-26T01:00:00Z"), NOW)   # too early
    assert not clv.needs_refresh(record([tip()], start="2026-12-25T21:00:00Z"), NOW)   # already started
    assert not clv.needs_refresh(record([tip()], status="graded"), NOW)
    assert not clv.needs_refresh(record([tip()], start=None), NOW)


def test_snapshot_writes_closing_and_survives_feed_failure():
    market = {"full": {"spread": [{"side": "away", "line": 5.5, "odds": 1.8}]}}
    data = {"games": {"1": record([tip()])}}
    assert clv.snapshot_closing(data, NOW, lambda h, a, d: market) == 1
    assert data["games"]["1"]["calls"][0]["closing"]["price_clv"] > 0

    broken = {"games": {"1": record([tip()])}}
    def fail(*args):
        raise OSError("down")
    assert clv.snapshot_closing(broken, NOW, fail) == 0
    assert "closing" not in broken["games"]["1"]["calls"][0]


def test_summary_and_format():
    calls = [tip(closing={"price_clv": 0.05, "line_clv": 0.0}) for _ in range(4)] + [tip(closing={"price_clv": -0.02, "line_clv": 0.0})]
    summary = clv.clv_summary({"games": {"1": record(calls)}})
    assert summary["overall"]["tips"] == 5 and summary["overall"]["share_beating_close"] == pytest.approx(0.8)
    assert "80% beat the closing price" in clv.format_clv(summary)
    assert clv.format_clv(clv.clv_summary({"games": {}})) == ""
