"""Shared test setup for every test file in this folder."""
import pytest


@pytest.fixture(autouse=True)
def no_real_injury_feed(monkeypatch):
    """
    No test may call ESPN. Unless a test installs its own fake, the default injury lookup reports
    'unavailable' (None), which is exactly what the runner sees when the real feed is down.
    """
    import nba_injuries
    monkeypatch.setattr(nba_injuries, "get_injury_report", lambda team_names, today: None)
