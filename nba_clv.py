"""
Closing-line value (CLV): the honest, fast test of whether a tip really had an edge.

THE IDEA
A bookmaker's price just before tip-off (the "closing line") is the best public
estimate of the truth, because it has absorbed all the news and bets. If we
keep taking prices that are BETTER than the closing price, we are beating the
market, and that shows up after dozens of tips instead of the hundreds that win
rates need. If our prices are usually worse than the close, the "edge" was
probably luck or a stale number.

WHAT THIS DOES
  * Every ~30 minutes on game days a workflow calls `snapshot_closing`: for each
    SENT tip whose game starts within the next hour it re-reads the odds feed and
    stores the current price/line next to the tip in the ledger. The last refresh
    before tip-off is the closing line.
  * `clv_summary` turns those into numbers (average price gain, share of tips that
    beat the close), shown in the daily track-record message.

READING A RESULT
  price_clv   tip odds / closing odds - 1     (+3% = we got a 3% better price than the close)
  line_clv    points of better line than the close (handicap: more points; totals: a better number)
Positive is good. About half of tips beating the close means no edge; clearly more means a real edge.

Every outside thing (odds feed, clock, store) is injectable. Failures never raise out of a refresh.
"""

import datetime

import nba_model as nm
from nba_ledger import JsonFileStore, LedgerError
from structured_logging import get_logger

log = get_logger("nba_clv")

REFRESH_WINDOW_MINUTES = 70     # refresh closing lines for games starting within this long
_FEED_FAILURES = (OSError, ValueError, KeyError, TypeError)   # requests errors subclass OSError


# ---------------------------------------------------------------- pure maths

def _price_clv(tip_odds, close_odds):
    if not tip_odds or not close_odds:
        return None
    return round(tip_odds / close_odds - 1, 4)


def closing_for_call(call, period_market):
    """
    Finds the matching closing price for one sent tip. `period_market` is the odds feed's
    {"moneyline", "spread", "totals"} for the tip's period. Returns a dict or None.
    """
    if not period_market:
        return None
    tip_type, side, line, tip_odds = call.get("tip_type"), call.get("side"), call.get("line"), call.get("odds")

    if tip_type == "moneyline":
        ml = period_market.get("moneyline") or {}
        close = ml.get("home_odds") if side == "home" else ml.get("away_odds")
        if not close:
            return None
        return {"close_odds": close, "close_line": None, "price_clv": _price_clv(tip_odds, close), "line_clv": None}

    if tip_type == "handicap":
        entries = [e for e in period_market.get("spread") or [] if e.get("side") == side and e.get("line") is not None]
        if not entries:
            return None
        same = next((e for e in entries if e["line"] == line), None)
        main = min(entries, key=lambda e: abs((e.get("odds") or 99) - 1.91))   # the line priced closest to even
        out = {"close_line": main["line"], "close_odds": main["odds"], "line_clv": None if line is None else round(line - main["line"], 2)}
        out["price_clv"] = _price_clv(tip_odds, same["odds"]) if same else None
        if same:
            out["close_odds"], out["close_line"] = same["odds"], same["line"]
            out["line_clv"] = 0.0
        return out

    if tip_type == "totals":
        totals = period_market.get("totals") or []
        key = "over_odds" if side == "over" else "under_odds"
        same = next((t for t in totals if t.get("line") == line and t.get(key)), None)
        if same:
            return {"close_odds": same[key], "close_line": line, "price_clv": _price_clv(tip_odds, same[key]), "line_clv": 0.0}
        main_line = nm.pick_main_line(totals, (0, 1000))
        if main_line is None or line is None:
            return None
        gain = (main_line - line) if side == "over" else (line - main_line)   # taking a better number than the close
        return {"close_odds": None, "close_line": main_line, "price_clv": None, "line_clv": round(gain, 2)}
    return None


def _minutes_until(start_time, now):
    try:
        start = datetime.datetime.fromisoformat(start_time.replace("Z", "+00:00"))
    except (AttributeError, ValueError):
        return None
    return (start - now).total_seconds() / 60.0


def needs_refresh(record, now):
    """Pending game, has sent tips, has a start time, and tips off within the refresh window."""
    if record.get("status") != "pending":
        return False
    if not any(c.get("kind") == "tip" and c.get("sent") for c in record.get("calls", [])):
        return False
    minutes = _minutes_until(record.get("start_time"), now)
    return minutes is not None and 0 <= minutes <= REFRESH_WINDOW_MINUTES


# ---------------------------------------------------------------- refresh (injected feed)

def snapshot_closing(data, now, get_markets):
    """Updates `closing` on sent tips of games about to start. Returns how many tips were updated."""
    updated = 0
    for record in data["games"].values():
        if not needs_refresh(record, now):
            continue
        try:
            markets = get_markets(record["home"], record["away"], record["game_date"])
        except _FEED_FAILURES as exc:
            log.warning("nba_clv_feed_failed", extra={"ctx": {"matchup": record.get("matchup"), "error": str(exc)}})
            continue
        for call in record["calls"]:
            if call.get("kind") != "tip" or not call.get("sent"):
                continue
            closing = closing_for_call(call, (markets or {}).get(call["period"]))
            if closing is None:
                continue
            call["closing"] = {**closing, "at": now.isoformat()}
            updated += 1
    log.info("nba_clv_snapshot_done", extra={"ctx": {"tips_updated": updated}})
    return updated


# ---------------------------------------------------------------- summary (pure)

def clv_summary(data):
    """Average CLV overall and by tip type, over sent tips that have a closing snapshot."""
    rows = []
    for record in data["games"].values():
        for call in record.get("calls", []):
            closing = call.get("closing")
            if call.get("kind") == "tip" and call.get("sent") and closing:
                rows.append((call["tip_type"], closing.get("price_clv"), closing.get("line_clv")))

    def summarise(items):
        prices = [p for _, p, _ in items if p is not None]
        lines = [l for _, _, l in items if l is not None]
        beat = [1 if (p is not None and p > 0) or (p is None and l is not None and l > 0) else 0
                for _, p, l in items if p is not None or l is not None]
        return {"tips": len(items),
                "avg_price_clv": None if not prices else sum(prices) / len(prices),
                "avg_line_clv": None if not lines else sum(lines) / len(lines),
                "share_beating_close": None if not beat else sum(beat) / len(beat)}

    by_type = {t: summarise([r for r in rows if r[0] == t]) for t in sorted({r[0] for r in rows})}
    return {"overall": summarise(rows), "by_type": by_type}


def format_clv(summary):
    overall = summary["overall"]
    if overall["tips"] < 5:
        return ""
    share = overall["share_beating_close"]
    price = overall["avg_price_clv"]
    parts = [f"Closing-line check ({overall['tips']} tips): {share * 100:.0f}% beat the closing price"]
    if price is not None:
        parts.append(f"average price {price * 100:+.1f}%")
    verdict = ("(about half is no edge; clearly more means a real edge)")
    return ", ".join(parts) + " " + verdict


def main():
    from nba_odds_fetcher import get_game_markets
    store = JsonFileStore()
    try:
        data = store.load()
    except LedgerError as exc:
        log.error("nba_clv_ledger_unreadable", extra={"ctx": {"error": str(exc)}})
        raise SystemExit(1)
    if snapshot_closing(data, datetime.datetime.now(datetime.timezone.utc), get_game_markets):
        try:
            store.save(data)
        except LedgerError as exc:
            log.error("nba_clv_save_failed", extra={"ctx": {"error": str(exc)}})
            raise SystemExit(1)


if __name__ == "__main__":
    main()
