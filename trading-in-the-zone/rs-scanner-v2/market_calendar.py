#!/usr/bin/env python3
"""Market trading calendar, DST handling, and strict closed-candle boundary utilities.

Supports:
- CRYPTO: 24/7 UTC, 30M and 4H closed boundaries
- TW: Asia/Taipei, 09:00-13:30, weekdays excluding TW holidays (1H and 1D)
- US: America/New_York (automatic EST/EDT DST via zoneinfo), 09:30-16:00,
      weekdays excluding US holidays (1H and 1D)
"""

from __future__ import annotations

import json
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

TZ_UTC = timezone.utc
TZ_TAIPEI = ZoneInfo("Asia/Taipei")
TZ_NY = ZoneInfo("America/New_York")

DEFAULT_RULES_PATH = Path(__file__).resolve().parent / "rules_config.json"

TF_MS = {
    "30M": 30 * 60 * 1000,
    "1H": 60 * 60 * 1000,
    "4H": 4 * 60 * 60 * 1000,
    "1D": 24 * 60 * 60 * 1000,
}


def load_rules_config(path: Optional[Path] = None) -> Dict[str, Any]:
    cfg_path = path or DEFAULT_RULES_PATH
    with open(cfg_path, "r", encoding="utf-8") as f:
        return json.load(f)


def parse_iso_dt(value: Optional[str]) -> Optional[datetime]:
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=TZ_TAIPEI)
        return dt
    except ValueError:
        return None


def to_utc_iso(dt: datetime) -> str:
    return dt.astimezone(TZ_UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def to_taipei_iso(dt: datetime) -> str:
    return dt.astimezone(TZ_TAIPEI).isoformat(timespec="seconds")


def ms_to_utc_iso(ts_ms: int) -> str:
    return to_utc_iso(datetime.fromtimestamp(ts_ms / 1000.0, tz=TZ_UTC))


def infer_market(instrument_id: str, hint: Optional[str] = None) -> str:
    if hint:
        h = hint.strip().upper()
        if h in ("CRYPTO", "加密貨幣"):
            return "CRYPTO"
        if h in ("TW", "TWSE", "TPEX", "台股"):
            return "TW"
        if h in ("US", "NASDAQ", "NYSE", "AMEX", "美股"):
            return "US"
    upper = (instrument_id or "").strip().upper()
    if upper.startswith(("BINANCE:", "BYBIT:", "OKX:", "GATE:", "MEXC:", "BITGET:")) or upper.endswith(("USDT.P", "USDT", "USDC.P")):
        return "CRYPTO"
    if upper.startswith(("TWSE:", "TPEX:")):
        return "TW"
    return "US"


def market_timeframes(market: str) -> Tuple[str, str]:
    """Return (high_tf, low_tf) following the existing trading strategy."""
    if market == "CRYPTO":
        return ("4H", "30M")
    return ("1D", "1H")


def _holidays_set(market: str, cfg: Dict[str, Any]) -> set[str]:
    mkt_cfg = cfg.get("markets", {}).get(market, {})
    return set(mkt_cfg.get("holidays2026", []))


def is_trading_day(market: str, d: date, cfg: Optional[Dict[str, Any]] = None) -> bool:
    if market == "CRYPTO":
        return True
    if d.weekday() >= 5:  # Sat/Sun
        return False
    cfg = cfg or load_rules_config()
    return d.isoformat() not in _holidays_set(market, cfg)


def prev_trading_day(market: str, d: date, cfg: Optional[Dict[str, Any]] = None) -> date:
    cur = d - timedelta(days=1)
    while not is_trading_day(market, cur, cfg):
        cur -= timedelta(days=1)
    return cur


def is_market_open(market: str, now_utc: Optional[datetime] = None, cfg: Optional[Dict[str, Any]] = None) -> bool:
    if market == "CRYPTO":
        return True
    now_utc = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    cfg = cfg or load_rules_config()
    if market == "TW":
        local = now_utc.astimezone(TZ_TAIPEI)
        if not is_trading_day("TW", local.date(), cfg):
            return False
        t = local.time()
        return time(9, 0) <= t < time(13, 30)
    if market == "US":
        local = now_utc.astimezone(TZ_NY)
        if not is_trading_day("US", local.date(), cfg):
            return False
        t = local.time()
        return time(9, 30) <= t < time(16, 0)
    return False


def candle_close_time_ms(market: str, timeframe: str, open_time_ms: int) -> int:
    """Compute exact candle close timestamp (ms) respecting market sessions."""
    tf = timeframe.upper()
    if market == "CRYPTO":
        return open_time_ms + TF_MS[tf]
    if market == "TW":
        open_local = datetime.fromtimestamp(open_time_ms / 1000.0, tz=TZ_UTC).astimezone(TZ_TAIPEI)
        session_close = datetime.combine(open_local.date(), time(13, 30), tzinfo=TZ_TAIPEI)
        if tf == "1D":
            return int(session_close.timestamp() * 1000)
        if tf == "1H":
            # TW 1H bars: 09:00-10:00, 10:00-11:00, 11:00-12:00, 12:00-13:00, 13:00-13:30
            candidate = open_local + timedelta(hours=1)
            close_dt = min(candidate, session_close)
            return int(close_dt.timestamp() * 1000)
    if market == "US":
        open_local = datetime.fromtimestamp(open_time_ms / 1000.0, tz=TZ_UTC).astimezone(TZ_NY)
        session_close = datetime.combine(open_local.date(), time(16, 0), tzinfo=TZ_NY)
        if tf == "1D":
            return int(session_close.timestamp() * 1000)
        if tf == "1H":
            # US 1H bars: 09:30-10:30, ..., 15:30-16:00 (handles EST/EDT automatically via TZ_NY)
            candidate = open_local + timedelta(hours=1)
            close_dt = min(candidate, session_close)
            return int(close_dt.timestamp() * 1000)
    return open_time_ms + TF_MS.get(tf, 3600 * 1000)


def is_candle_closed(
    market: str,
    timeframe: str,
    open_time_ms: int,
    now_utc: Optional[datetime] = None,
    grace_seconds: int = 5,
    explicit_close_ms: Optional[int] = None,
) -> bool:
    """Strict closed-candle check so in-progress candles never trigger signals."""
    now_ms = int((now_utc or datetime.now(TZ_UTC)).timestamp() * 1000)
    close_ms = explicit_close_ms if explicit_close_ms is not None else candle_close_time_ms(market, timeframe, open_time_ms)
    return now_ms >= close_ms + grace_seconds * 1000


def expected_latest_closed_candle(
    market: str,
    timeframe: str,
    now_utc: Optional[datetime] = None,
    cfg: Optional[Dict[str, Any]] = None,
) -> datetime:
    """Return the UTC close timestamp of the most recent candle that SHOULD be closed by now_utc."""
    now_utc = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    cfg = cfg or load_rules_config()
    tf = timeframe.upper()

    if market == "CRYPTO":
        step_sec = TF_MS[tf] // 1000
        epoch = int(now_utc.timestamp())
        floored = (epoch // step_sec) * step_sec
        return datetime.fromtimestamp(floored, tz=TZ_UTC)

    if market == "TW":
        local = now_utc.astimezone(TZ_TAIPEI)
        d = local.date()
        if not is_trading_day("TW", d, cfg):
            pd = prev_trading_day("TW", d, cfg)
            return datetime.combine(pd, time(13, 30), tzinfo=TZ_TAIPEI).astimezone(TZ_UTC)
        close_dt = datetime.combine(d, time(13, 30), tzinfo=TZ_TAIPEI)
        if tf == "1D":
            if local >= close_dt:
                return close_dt.astimezone(TZ_UTC)
            pd = prev_trading_day("TW", d, cfg)
            return datetime.combine(pd, time(13, 30), tzinfo=TZ_TAIPEI).astimezone(TZ_UTC)
        # 1H bars close at 10:00, 11:00, 12:00, 13:00, 13:30
        boundaries = [time(10, 0), time(11, 0), time(12, 0), time(13, 0), time(13, 30)]
        passed = [b for b in boundaries if local >= datetime.combine(d, b, tzinfo=TZ_TAIPEI)]
        if passed:
            return datetime.combine(d, passed[-1], tzinfo=TZ_TAIPEI).astimezone(TZ_UTC)
        pd = prev_trading_day("TW", d, cfg)
        return datetime.combine(pd, time(13, 30), tzinfo=TZ_TAIPEI).astimezone(TZ_UTC)

    if market == "US":
        local = now_utc.astimezone(TZ_NY)
        d = local.date()
        if not is_trading_day("US", d, cfg):
            pd = prev_trading_day("US", d, cfg)
            return datetime.combine(pd, time(16, 0), tzinfo=TZ_NY).astimezone(TZ_UTC)
        close_dt = datetime.combine(d, time(16, 0), tzinfo=TZ_NY)
        if tf == "1D":
            if local >= close_dt:
                return close_dt.astimezone(TZ_UTC)
            pd = prev_trading_day("US", d, cfg)
            return datetime.combine(pd, time(16, 0), tzinfo=TZ_NY).astimezone(TZ_UTC)
        # 1H bars close at 10:30, 11:30, 12:30, 13:30, 14:30, 15:30, 16:00
        boundaries = [time(10, 30), time(11, 30), time(12, 30), time(13, 30), time(14, 30), time(15, 30), time(16, 0)]
        passed = [b for b in boundaries if local >= datetime.combine(d, b, tzinfo=TZ_NY)]
        if passed:
            return datetime.combine(d, passed[-1], tzinfo=TZ_NY).astimezone(TZ_UTC)
        pd = prev_trading_day("US", d, cfg)
        return datetime.combine(pd, time(16, 0), tzinfo=TZ_NY).astimezone(TZ_UTC)

    return now_utc


def detect_scan_gaps(scan_times_iso: List[str], expected_max_gap_hours: float = 8.0) -> List[Dict[str, Any]]:
    """Identify uncovered time windows in historical scan runs (for Missed Move Research Lab)."""
    dts = sorted(dt for dt in (parse_iso_dt(s) for s in scan_times_iso) if dt is not None)
    gaps: List[Dict[str, Any]] = []
    for prev_dt, cur_dt in zip(dts, dts[1:]):
        delta_h = (cur_dt - prev_dt).total_seconds() / 3600.0
        if delta_h > expected_max_gap_hours:
            gaps.append({
                "from": to_taipei_iso(prev_dt),
                "to": to_taipei_iso(cur_dt),
                "gapHours": round(delta_h, 2),
                "missed30mBars": max(0, int((delta_h * 60) // 30) - 1),
            })
    return gaps
