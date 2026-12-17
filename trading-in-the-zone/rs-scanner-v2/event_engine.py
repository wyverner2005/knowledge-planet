#!/usr/bin/env python3
"""RS Scanner v2.0 — Event-Driven Engine & Chronological Candle Replay.

Principles:
1. Reuse existing rs-v4-scanner grading & pattern semantics (no reinvented grading).
2. Deterministic, stable event_id based on:
   market | instrument_id | setup_id | timeframe | event_type | candle_close_time
3. Never create a new event merely because scanTime changed.
4. Strictly chronological candle-by-candle replay with zero look-ahead bias.
5. Never fabricate grades/patterns when symbolMeta or warmup candles are insufficient.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from market_calendar import (
    TZ_UTC,
    candle_close_time_ms,
    infer_market,
    is_candle_closed,
    load_rules_config,
    market_timeframes,
    ms_to_utc_iso,
    parse_iso_dt,
    to_taipei_iso,
    to_utc_iso,
)

VALID_EVENT_TYPES = (
    "FIRST_SEEN",
    "EARLY_SETUP",
    "HTF_BREAKOUT",
    "HTF_RETEST",
    "LTF_STRUCTURE",
    "LTF_CONFIRMATION",
    "GRADE_UPGRADE",
    "GRADE_DOWNGRADE",
    "INVALIDATED",
    "NEW_SETUP",
)

EVENT_PRIORITY = {
    "GRADE_UPGRADE": 100,
    "HTF_BREAKOUT": 92,
    "NEW_SETUP": 88,
    "LTF_CONFIRMATION": 85,
    "HTF_RETEST": 80,
    "EARLY_SETUP": 74,
    "LTF_STRUCTURE": 70,
    "FIRST_SEEN": 60,
    "GRADE_DOWNGRADE": 35,
    "INVALIDATED": 20,
}

EVENT_RADAR_BUCKET = {
    "FIRST_SEEN": "emerging",
    "EARLY_SETUP": "emerging",
    "LTF_STRUCTURE": "emerging",
    "NEW_SETUP": "emerging",
    "HTF_BREAKOUT": "breakout",
    "HTF_RETEST": "breakout",
    "LTF_CONFIRMATION": "breakout",
    "GRADE_UPGRADE": "upgrade",
    "GRADE_DOWNGRADE": "archive",
    "INVALIDATED": "archive",
}

EVENT_LABELS_ZH = {
    "FIRST_SEEN": "首次入選",
    "EARLY_SETUP": "行情萌芽",
    "HTF_BREAKOUT": "高週期突破",
    "HTF_RETEST": "高週期回測",
    "LTF_STRUCTURE": "低週期緩步上行",
    "LTF_CONFIRMATION": "低週期回踩轉強",
    "GRADE_UPGRADE": "評級升級",
    "GRADE_DOWNGRADE": "評級下降",
    "INVALIDATED": "結構失效",
    "NEW_SETUP": "新一輪結構",
}


def display_symbol_of(instrument_id: str) -> str:
    s = (instrument_id or "").strip().upper()
    return s.split(":", 1)[1] if ":" in s else s


def canonical_event_id(
    market: str,
    instrument_id: str,
    setup_id: str,
    timeframe: str,
    event_type: str,
    candle_close_time: str,
) -> str:
    """Generate a stable deterministic event_id independent of scanTime."""
    dt = parse_iso_dt(candle_close_time)
    norm_time = to_utc_iso(dt) if dt else str(candle_close_time).strip()
    key = "|".join([
        market.upper(),
        instrument_id.upper(),
        setup_id,
        timeframe.upper(),
        event_type.upper(),
        norm_time,
    ])
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]
    return f"evt_{digest}"


def build_setup_id(instrument_id: str, high_tf: str, anchor_time: str) -> str:
    """Stable setup_id anchored to the breakout candle (or first appearance bucket).

    Repeated scans or new highs during the same breakout wave share the exact same setup_id.
    """
    dt = parse_iso_dt(anchor_time)
    norm = to_utc_iso(dt)[:16].replace(":", "").replace("-", "") if dt else str(anchor_time)[:16]
    raw = f"{instrument_id.upper()}|{high_tf.upper()}|{norm}"
    return f"stp_{hashlib.sha256(raw.encode('utf-8')).hexdigest()[:12]}"


def compute_ma(values: List[float], period: int, ma_type: str = "SMA") -> List[Optional[float]]:
    out: List[Optional[float]] = [None] * len(values)
    if len(values) < period or period <= 0:
        return out
    if ma_type.upper() == "EMA":
        k = 2.0 / (period + 1.0)
        ema = sum(values[:period]) / period
        out[period - 1] = ema
        for i in range(period, len(values)):
            ema = values[i] * k + ema * (1.0 - k)
            out[i] = ema
    else:
        running = 0.0
        for i, v in enumerate(values):
            running += v
            if i >= period:
                running -= values[i - period]
            if i >= period - 1:
                out[i] = running / period
    return out


def evaluate_validity(
    meta: Optional[Dict[str, Any]],
    event_time_iso: str,
    now_utc: Optional[datetime],
    market: str,
    backfilled: bool,
    cfg: Dict[str, Any],
    invalidated: bool = False,
) -> str:
    """Determine ACTIVE / EXTENDED / INVALIDATED / EXPIRED_BACKFILL."""
    if invalidated:
        return "INVALIDATED"
    ev_rules = cfg.get("eventRules", {})
    mkt_cfg = cfg.get("markets", {}).get(market, {})
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    ev_dt = parse_iso_dt(event_time_iso)

    if backfilled and ev_dt is not None:
        expire_h = float(mkt_cfg.get("backfillExpireHours", 24))
        age_h = (now_dt - ev_dt.astimezone(TZ_UTC)).total_seconds() / 3600.0
        if age_h > expire_h:
            return "EXPIRED_BACKFILL"

    if meta:
        dist_ma60 = meta.get("distMa60Pct")
        spread = meta.get("spreadPct")
        if (
            (isinstance(dist_ma60, (int, float)) and dist_ma60 >= float(ev_rules.get("extendedDistMa60Pct", 18.0)))
            or (isinstance(spread, (int, float)) and spread >= float(ev_rules.get("extendedSpreadPct", 10.0)))
        ):
            return "EXTENDED"
    return "ACTIVE"


def grade_rank(grade: Optional[str], cfg: Dict[str, Any]) -> int:
    if not grade:
        return -1
    ranks = cfg.get("eventRules", {}).get("gradeRank", {"S": 4, "A": 3, "B": 2, "C": 1, "D": 0})
    return int(ranks.get(str(grade).upper(), -1))


def infer_events_from_observation_record(
    instrument_id: str,
    category_name: str,
    meta: Optional[Dict[str, Any]],
    prev_state: Optional[Dict[str, Any]],
    detected_at_iso: str,
    now_utc: Optional[datetime] = None,
    cfg: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Convert one chronological observation.json entry into deterministic v2 event(s) and updated symbol_state.

    - Reuses existing grade / previousGrade / breakoutTime / confirmation / lowPattern / waiting.
    - Never fabricates grade or pattern when meta is None (legacy pre-12/09 records).
    - Keeps the same setup_id across repeated scans of the same breakout wave.
    """
    cfg = cfg or load_rules_config()
    rule_version = cfg.get("ruleVersion", "rs_v2.0.0")
    market = infer_market(instrument_id, meta.get("market") if meta else None)
    high_tf, low_tf = market_timeframes(market)
    disp = display_symbol_of(instrument_id)

    # Legacy record without symbolMeta: mark strictly as historical appearance only.
    if not meta:
        approx_time = _category_to_iso(category_name) or detected_at_iso
        setup_id = prev_state["current_setup_id"] if prev_state else build_setup_id(instrument_id, high_tf, approx_time)
        events: List[Dict[str, Any]] = []
        if prev_state is None:
            eid = canonical_event_id(market, instrument_id, setup_id, high_tf, "FIRST_SEEN", approx_time)
            events.append({
                "event_id": eid,
                "setup_id": setup_id,
                "market": market,
                "instrument_id": instrument_id,
                "display_symbol": disp,
                "event_type": "FIRST_SEEN",
                "timeframe": high_tf,
                "event_time": approx_time,
                "detected_at": detected_at_iso,
                "backfilled": False,
                "prev_grade": None,
                "curr_grade": None,
                "reason": f"舊版觀察紀錄出現（分組 {category_name}，無 symbolMeta，不補造評級）",
                "radar_bucket": "archive",
                "priority_score": 30,
                "validity_status": "INSUFFICIENT_DATA",
                "data_quality": "LEGACY_NO_META_APPEARANCE",
                "rule_version": rule_version,
                "payload": {"category": category_name, "legacy": True},
            })
        new_state = {
            "instrument_id": instrument_id,
            "market": market,
            "display_symbol": disp,
            "high_tf": high_tf,
            "low_tf": low_tf,
            "current_setup_id": setup_id,
            "current_grade": prev_state["current_grade"] if prev_state else None,
            "previous_grade": prev_state["previous_grade"] if prev_state else None,
            "phase": prev_state["phase"] if prev_state else "LEGACY",
            "validity_status": prev_state["validity_status"] if prev_state else "INSUFFICIENT_DATA",
            "first_seen_at": prev_state["first_seen_at"] if prev_state else approx_time,
            "first_breakout_at": prev_state["first_breakout_at"] if prev_state else None,
            "last_event_id": events[-1]["event_id"] if events else (prev_state["last_event_id"] if prev_state else None),
            "last_event_type": events[-1]["event_type"] if events else (prev_state["last_event_type"] if prev_state else "FIRST_SEEN"),
            "last_event_time": events[-1]["event_time"] if events else (prev_state["last_event_time"] if prev_state else approx_time),
            "last_scan_time": approx_time,
            "last_data_time": prev_state["last_data_time"] if prev_state else None,
            "seen_count": (prev_state["seen_count"] + 1) if prev_state else 1,
            "low_pattern": prev_state["low_pattern"] if prev_state else None,
            "spread_pct": prev_state["spread_pct"] if prev_state else None,
            "dist_ma60_pct": prev_state["dist_ma60_pct"] if prev_state else None,
            "reason_summary": prev_state["reason_summary"] if prev_state else "歷史出現（舊版無 symbolMeta）",
            "meta": prev_state["meta"] if prev_state else None,
            "tv_link": prev_state["tv_link"] if prev_state else f"https://www.tradingview.com/chart/?symbol={instrument_id}",
            "data_quality": prev_state["data_quality"] if prev_state else "LEGACY_NO_META_APPEARANCE",
        }
        return events, new_state

    # Record WITH symbolMeta (rs-v4-scanner output)
    high_tf = str(meta.get("highTf") or high_tf).upper()
    low_tf = str(meta.get("lowTf") or low_tf).upper()
    scan_time = meta.get("scanTime") or detected_at_iso
    data_time = meta.get("dataTime") or scan_time
    breakout_time = meta.get("breakoutTime")
    curr_grade = meta.get("grade")
    prev_grade_meta = meta.get("previousGrade")
    prior_state_grade = prev_state.get("current_grade") if prev_state else None
    effective_prev_grade = prev_grade_meta if prev_grade_meta is not None else prior_state_grade
    low_pattern = meta.get("lowPattern") or ""
    confirmations = list(meta.get("confirmation") or [])
    waiting = list(meta.get("waiting") or [])
    low_features = list(meta.get("lowFeatures") or [])

    anchor_time = breakout_time or data_time or scan_time
    new_setup_id = build_setup_id(instrument_id, high_tf, anchor_time)

    # Determine if this is genuinely a NEW_SETUP vs continuation of the same breakout wave
    is_new_setup = False
    if prev_state is None:
        setup_id = new_setup_id
    elif prev_state.get("data_quality") == "LEGACY_NO_META_APPEARANCE":
        setup_id = new_setup_id
    elif prev_state["current_setup_id"] != new_setup_id:
        # Breakout anchor changed! Check minimum gap so minor timestamp jitter doesn't spawn fake NEW_SETUP
        prev_bo = parse_iso_dt(prev_state.get("first_breakout_at"))
        cur_bo = parse_iso_dt(breakout_time)
        min_gap_h = (
            float(cfg["eventRules"]["newSetupMinGapHoursCrypto"])
            if market == "CRYPTO"
            else float(cfg["eventRules"]["newSetupMinGapHoursStock"])
        )
        if prev_bo and cur_bo and abs((cur_bo - prev_bo).total_seconds()) / 3600.0 >= min_gap_h:
            setup_id = new_setup_id
            is_new_setup = True
        elif prev_state.get("validity_status") == "INVALIDATED":
            setup_id = new_setup_id
            is_new_setup = True
        else:
            setup_id = prev_state["current_setup_id"]
    else:
        setup_id = prev_state["current_setup_id"]

    validity = evaluate_validity(meta, data_time, now_utc, market, backfilled=False, cfg=cfg)
    events = []

    def add_event(ev_type: str, tf: str, ev_time: str, reason: str, p_grade: Optional[str] = None, c_grade: Optional[str] = None) -> None:
        eid = canonical_event_id(market, instrument_id, setup_id, tf, ev_type, ev_time)
        prio = EVENT_PRIORITY.get(ev_type, 50)
        if c_grade == "S":
            prio += 15
        elif c_grade == "A":
            prio += 8
        if validity == "EXTENDED":
            prio -= 18
        events.append({
            "event_id": eid,
            "setup_id": setup_id,
            "market": market,
            "instrument_id": instrument_id,
            "display_symbol": disp,
            "event_type": ev_type,
            "timeframe": tf,
            "event_time": ev_time,
            "detected_at": scan_time,
            "backfilled": False,
            "prev_grade": p_grade,
            "curr_grade": c_grade or curr_grade,
            "reason": reason,
            "radar_bucket": EVENT_RADAR_BUCKET.get(ev_type, "emerging"),
            "priority_score": prio,
            "validity_status": validity,
            "data_quality": "KNOWN_META_SAMPLE",
            "rule_version": rule_version,
            "payload": {
                "category": category_name,
                "lowPattern": low_pattern,
                "confirmation": confirmations,
                "waiting": waiting,
                "spreadPct": meta.get("spreadPct"),
                "distMa60Pct": meta.get("distMa60Pct"),
                "breakoutTime": breakout_time,
                "keyLevel": meta.get("keyLevel"),
            },
        })

    # 1. First seen or New setup
    if prev_state is None:
        add_event(
            "FIRST_SEEN",
            high_tf,
            data_time,
            f"首次進入 RS 觀察（{curr_grade}級｜{low_pattern or '結構初現'}）",
            effective_prev_grade,
            curr_grade,
        )
    elif is_new_setup:
        add_event(
            "NEW_SETUP",
            high_tf,
            breakout_time or data_time,
            f"新波段結構啟動（新突破時間 {breakout_time or data_time}｜{curr_grade}級）",
            prior_state_grade,
            curr_grade,
        )

    # 2. High-timeframe breakout (anchored to breakoutTime so repeated scans NEVER duplicate it!)
    if breakout_time:
        vol_info = ""
        if meta.get("volumeRatio20Avg"):
            vol_info = f" · 均量 {meta['volumeRatio20Avg']}x"
        add_event(
            "HTF_BREAKOUT",
            high_tf,
            breakout_time,
            f"{high_tf} 突破前高 {meta.get('priorHigh') or ''}{vol_info}".strip(),
            effective_prev_grade,
            curr_grade,
        )

    # 3. Grade transitions (only when rank actually changes!)
    prev_r = grade_rank(effective_prev_grade, cfg)
    curr_r = grade_rank(curr_grade, cfg)
    if effective_prev_grade and curr_grade and effective_prev_grade != curr_grade:
        if curr_r > prev_r:
            conf_str = "、".join(confirmations) if confirmations else (low_pattern or "結構轉強")
            add_event(
                "GRADE_UPGRADE",
                low_tf,
                data_time,
                f"評級升級 {effective_prev_grade} → {curr_grade}（{conf_str}）",
                effective_prev_grade,
                curr_grade,
            )
        elif curr_r < prev_r:
            wait_str = f"；等待：{'、'.join(waiting)}" if waiting else ""
            add_event(
                "GRADE_DOWNGRADE",
                low_tf,
                data_time,
                f"評級調整 {effective_prev_grade} → {curr_grade}{wait_str}",
                effective_prev_grade,
                curr_grade,
            )

    # 4. Specific structural events (only emit when newly observed on this setup or confirmation changes)
    prev_meta = (prev_state or {}).get("meta") or {}
    prev_conf = set(prev_meta.get("confirmation") or [])
    prev_pattern = prev_meta.get("lowPattern") or ""

    has_htf_retest = any("回測" in c for c in confirmations)
    had_htf_retest = any("回測" in c for c in prev_conf)
    if has_htf_retest and (not had_htf_retest or is_new_setup or prev_state is None):
        add_event(
            "HTF_RETEST",
            high_tf,
            data_time,
            f"{high_tf} 回測突破區守穩（{low_pattern or curr_grade + '級'}）",
            effective_prev_grade,
            curr_grade,
        )

    has_ltf_conf = any(("回踩" in c or "收針" in c or "突破近高" in c) for c in confirmations)
    had_ltf_conf = any(("回踩" in c or "收針" in c or "突破近高" in c) for c in prev_conf)
    if has_ltf_conf and (not had_ltf_conf or is_new_setup or prev_state is None):
        matched = [c for c in confirmations if ("回踩" in c or "收針" in c or "突破近高" in c)]
        add_event(
            "LTF_CONFIRMATION",
            low_tf,
            data_time,
            f"{low_tf} {'、'.join(matched)}",
            effective_prev_grade,
            curr_grade,
        )

    if low_pattern and (low_pattern != prev_pattern or prev_state is None or is_new_setup):
        ev_t = "LTF_STRUCTURE" if "緩步" in low_pattern else "EARLY_SETUP"
        if not has_ltf_conf and ev_t == "EARLY_SETUP":
            add_event(
                "EARLY_SETUP",
                low_tf,
                data_time,
                f"{low_tf} 結構形成：{low_pattern}",
                effective_prev_grade,
                curr_grade,
            )
        elif "緩步" in low_pattern:
            add_event(
                "LTF_STRUCTURE",
                low_tf,
                data_time,
                f"{low_tf} 有序緩步上行（{len(low_features)} 項特徵符合）",
                effective_prev_grade,
                curr_grade,
            )

    # Pick primary headline event for symbol_state
    primary_ev = None
    if events:
        primary_ev = max(events, key=lambda e: (e["priority_score"], e["event_time"]))
    elif prev_state:
        primary_ev = {
            "event_id": prev_state.get("last_event_id"),
            "event_type": prev_state.get("last_event_type"),
            "event_time": prev_state.get("last_event_time"),
            "reason": prev_state.get("reason_summary"),
        }

    # Phase summary
    if validity == "INVALIDATED":
        phase = "INVALIDATED"
    elif validity == "EXTENDED":
        phase = "EXTENDED"
    elif curr_grade == "S" or (primary_ev and primary_ev["event_type"] == "GRADE_UPGRADE"):
        phase = "UPGRADED"
    elif primary_ev and primary_ev["event_type"] in ("HTF_BREAKOUT", "HTF_RETEST", "LTF_CONFIRMATION"):
        phase = "BREAKOUT"
    else:
        phase = "EMERGING"

    first_seen_at = prev_state["first_seen_at"] if prev_state else (data_time or scan_time)
    first_breakout_at = breakout_time or (prev_state.get("first_breakout_at") if prev_state else None)
    if prev_state and prev_state.get("first_breakout_at") and not is_new_setup:
        first_breakout_at = prev_state["first_breakout_at"]

    reason_parts = []
    if effective_prev_grade and curr_grade and effective_prev_grade != curr_grade:
        reason_parts.append(f"{effective_prev_grade}→{curr_grade}")
    if confirmations:
        reason_parts.append(" · ".join(confirmations[:2]))
    elif low_pattern:
        reason_parts.append(low_pattern)
    if waiting and not confirmations:
        reason_parts.append(f"待:{waiting[0]}")

    new_state = {
        "instrument_id": instrument_id,
        "market": market,
        "display_symbol": disp,
        "high_tf": high_tf,
        "low_tf": low_tf,
        "current_setup_id": setup_id,
        "current_grade": curr_grade,
        "previous_grade": effective_prev_grade,
        "phase": phase,
        "validity_status": validity,
        "first_seen_at": first_seen_at,
        "first_breakout_at": first_breakout_at,
        "last_event_id": primary_ev["event_id"] if primary_ev else None,
        "last_event_type": primary_ev["event_type"] if primary_ev else None,
        "last_event_time": primary_ev["event_time"] if primary_ev else data_time,
        "last_scan_time": scan_time,
        "last_data_time": data_time,
        "seen_count": (prev_state["seen_count"] + 1) if prev_state else 1,
        "low_pattern": low_pattern,
        "spread_pct": meta.get("spreadPct"),
        "dist_ma60_pct": meta.get("distMa60Pct"),
        "reason_summary": "｜".join(reason_parts) if reason_parts else (primary_ev["reason"] if primary_ev else ""),
        "meta": meta,
        "tv_link": meta.get("tvLink") or f"https://www.tradingview.com/chart/?symbol={instrument_id}",
        "data_quality": "KNOWN_META_SAMPLE",
    }
    return events, new_state


def replay_candles_chronologically(
    market: str,
    instrument_id: str,
    timeframe: str,
    candles: List[Dict[str, Any]],
    cursor_close_iso: Optional[str],
    existing_state: Optional[Dict[str, Any]],
    now_utc: Optional[datetime] = None,
    backfilled: bool = True,
    ma_type: str = "SMA",
    cfg: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Chronological candle-by-candle event evaluator with ZERO look-ahead bias.

    - Requires >= warmupBars (default 65) candles before making structural claims.
    - Strictly ignores unclosed candles (checked against now_utc + market calendar).
    - Processes only candles whose close_time > cursor_close_iso.
    - Returns {status, events, updated_state, last_closed_candle_time, processed_bars, history_rows}.
    """
    cfg = cfg or load_rules_config()
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    rule_version = cfg.get("ruleVersion", "rs_v2.0.0")
    ind = cfg.get("indicators", {})
    ev_rules = cfg.get("eventRules", {})
    warmup = int(ind.get("warmupBars", 65))
    prior_high_len = int(ind.get("priorHighLen", 20))
    vol_avg_len = int(ind.get("volAvgLen", 20))
    spike_mult = float(ind.get("spikeMult1", 2.5))
    tf = timeframe.upper()
    high_tf, low_tf = market_timeframes(market)
    disp = display_symbol_of(instrument_id)

    # Filter strictly to CLOSED candles sorted ascending by open_time
    closed: List[Dict[str, Any]] = []
    for c in sorted(candles or [], key=lambda x: int(x["time"])):
        open_ms = int(c["time"])
        close_ms = int(c.get("closeTime") or candle_close_time_ms(market, tf, open_ms))
        if not is_candle_closed(market, tf, open_ms, now_utc=now_dt, explicit_close_ms=close_ms):
            continue
        c_copy = dict(c)
        c_copy["closeTime"] = close_ms
        if "quoteVolume" not in c_copy or c_copy["quoteVolume"] is None:
            c_copy["quoteVolume"] = float(c_copy.get("close", 0.0)) * float(c_copy.get("volume", 0.0))
        closed.append(c_copy)

    if len(closed) < warmup:
        return {
            "status": "INSUFFICIENT_DATA",
            "events": [],
            "updated_state": existing_state,
            "last_closed_candle_time": ms_to_utc_iso(closed[-1]["closeTime"]) if closed else cursor_close_iso,
            "processed_bars": 0,
            "history_rows": [],
            "reason": f"已收盤 K 棒僅 {len(closed)} 根（需至少 {warmup} 根均線預熱資料），無法判定",
        }

    cursor_dt = parse_iso_dt(cursor_close_iso) if cursor_close_iso else None
    cursor_ms = int(cursor_dt.timestamp() * 1000) if cursor_dt else -1

    closes = [float(c["close"]) for c in closed]
    qvols = [float(c["quoteVolume"]) for c in closed]
    ma30 = compute_ma(closes, 30, ma_type)
    ma45 = compute_ma(closes, 45, ma_type)
    ma60 = compute_ma(closes, 60, ma_type)
    vol_ma20 = compute_ma(qvols, vol_avg_len, "SMA")

    # Track setup state strictly forward in time (no future peek!)
    setup_id = existing_state["current_setup_id"] if existing_state else None
    breakout_level: Optional[float] = None
    breakout_low: Optional[float] = None
    breakout_time_iso: Optional[str] = existing_state.get("first_breakout_at") if existing_state else None
    if existing_state and existing_state.get("meta") and isinstance(existing_state["meta"], dict):
        kl = existing_state["meta"].get("keyLevel") or {}
        breakout_level = kl.get("prior_high") or existing_state["meta"].get("priorHigh")
        breakout_low = kl.get("breakout_low") or existing_state["meta"].get("baseLow")

    below_ma60_streak = 0
    was_invalidated = (existing_state or {}).get("validity_status") == "INVALIDATED"
    emitted_events: List[Dict[str, Any]] = []
    history_rows: List[Dict[str, Any]] = []
    processed = 0
    detected_iso = to_utc_iso(now_dt)

    for i in range(warmup - 1, len(closed)):
        c = closed[i]
        close_ms = int(c["closeTime"])
        if close_ms <= cursor_ms:
            # Update internal structural context from historical warmup without re-emitting past cursor
            if i >= prior_high_len:
                prior_hi = max(float(closed[j]["high"]) for j in range(i - prior_high_len, i))
                if c["close"] >= c["open"] and c["close"] > prior_hi:
                    if setup_id is None or was_invalidated:
                        bo_iso = ms_to_utc_iso(close_ms)
                        setup_id = build_setup_id(instrument_id, high_tf, bo_iso)
                        breakout_level = prior_hi
                        breakout_low = float(c["low"])
                        breakout_time_iso = bo_iso
                        was_invalidated = False
            continue

        processed += 1
        close_iso = ms_to_utc_iso(close_ms)
        m30, m45, m60 = ma30[i], ma45[i], ma60[i]
        vma_prev = vol_ma20[i - 1] if i > 0 else None
        if m30 is None or m45 is None or m60 is None:
            continue

        aligned = (m30 > m45 > m60) and (c["close"] > m30) and (ma30[i - 6] is not None and m30 > ma30[i - 6])
        spread_pct = round(((m30 - m60) / m60) * 100.0, 2) if m60 > 0 else None
        dist_ma60_pct = round(((c["close"] - m60) / m60) * 100.0, 2) if m60 > 0 else None
        prior_hi = max(float(closed[j]["high"]) for j in range(i - prior_high_len, i))
        vol_ratio_20 = round(qvols[i] / vma_prev, 2) if (vma_prev and vma_prev > 0) else None
        vol_ratio_prev = round(qvols[i] / qvols[i - 1], 2) if (i > 0 and qvols[i - 1] > 0) else None

        is_breakout = (c["close"] >= c["open"]) and (c["close"] > prior_hi)
        is_vol_spike = (vol_ratio_20 is not None and vol_ratio_20 >= spike_mult)

        # Track consecutive closes below MA60 for invalidation
        if c["close"] < m60:
            below_ma60_streak += 1
        else:
            below_ma60_streak = 0

        synthetic_meta = {
            "distMa60Pct": dist_ma60_pct,
            "spreadPct": spread_pct,
            "priorHigh": round(prior_hi, 6),
            "volumeRatio20Avg": vol_ratio_20,
            "volumeRatioPrev": vol_ratio_prev,
        }

        def emit(ev_type: str, reason: str, invalidated: bool = False) -> None:
            nonlocal setup_id
            if setup_id is None:
                setup_id = build_setup_id(instrument_id, high_tf, close_iso)
            validity = evaluate_validity(synthetic_meta, close_iso, now_dt, market, backfilled=backfilled, cfg=cfg, invalidated=invalidated)
            eid = canonical_event_id(market, instrument_id, setup_id, tf, ev_type, close_iso)
            prio = EVENT_PRIORITY.get(ev_type, 50)
            if validity == "EXPIRED_BACKFILL":
                prio -= 25
            elif validity == "EXTENDED":
                prio -= 18
            emitted_events.append({
                "event_id": eid,
                "setup_id": setup_id,
                "market": market,
                "instrument_id": instrument_id,
                "display_symbol": disp,
                "event_type": ev_type,
                "timeframe": tf,
                "event_time": close_iso,
                "detected_at": detected_iso,
                "backfilled": bool(backfilled),
                "prev_grade": (existing_state or {}).get("current_grade"),
                "curr_grade": (existing_state or {}).get("current_grade"),
                "reason": reason,
                "radar_bucket": "backfill" if backfilled else EVENT_RADAR_BUCKET.get(ev_type, "emerging"),
                "priority_score": prio,
                "validity_status": validity,
                "data_quality": "LIVE_CANDLE",
                "rule_version": rule_version,
                "payload": {
                    "close": c["close"],
                    "high": c["high"],
                    "low": c["low"],
                    "ma30": round(m30, 6),
                    "ma45": round(m45, 6),
                    "ma60": round(m60, 6),
                    "spreadPct": spread_pct,
                    "distMa60Pct": dist_ma60_pct,
                    "volumeRatio20Avg": vol_ratio_20,
                    "backfilled": bool(backfilled),
                },
            })

        # A. Check invalidation on existing active setup
        inv_bars = int(ev_rules.get("invalidationCloseBelowMa60Bars", 2))
        below_base = (
            breakout_low is not None
            and c["close"] < breakout_low * (1.0 - float(ev_rules.get("invalidationBelowBaseLowPct", 0.5)) / 100.0)
        )
        if setup_id is not None and not was_invalidated and (below_ma60_streak >= inv_bars or below_base):
            was_invalidated = True
            why = f"連續 {below_ma60_streak} 根收破 MA60" if below_ma60_streak >= inv_bars else f"收盤跌破突破低點 {breakout_low:.4g}"
            emit("INVALIDATED", f"{tf} 結構失效（{why}）", invalidated=True)

        # B. High timeframe events (4H for Crypto, 1D for TW/US)
        if tf == high_tf:
            if is_breakout:
                if setup_id is None or was_invalidated:
                    # Brand-new setup wave!
                    setup_id = build_setup_id(instrument_id, high_tf, close_iso)
                    breakout_level = prior_hi
                    breakout_low = float(c["low"])
                    breakout_time_iso = close_iso
                    if was_invalidated:
                        was_invalidated = False
                        emit("NEW_SETUP", f"{tf} 舊結構結束後新突破前高 {prior_hi:.4g}" + (f"（均量 {vol_ratio_20}x）" if is_vol_spike else ""))
                    emit("HTF_BREAKOUT", f"{tf} 突破前20根高點 {prior_hi:.4g}" + (f" · 突兀量 {vol_ratio_20}x" if is_vol_spike else ""))
                # Note: subsequent new highs inside the SAME active setup do NOT spawn NEW_SETUP!
            elif setup_id is not None and not was_invalidated and breakout_level is not None:
                tol = float(ev_rules.get("retestTolerancePct", 1.5)) / 100.0
                touched_level = (c["low"] <= breakout_level * (1.0 + tol)) and (c["close"] >= breakout_level * (1.0 - tol))
                touched_ma = any(c["low"] <= m and c["close"] >= m for m in (m30, m45, m60))
                if (touched_level or touched_ma) and c["close"] >= c["open"] and aligned:
                    emit("HTF_RETEST", f"{tf} 回測突破區/均線守穩（收 {c['close']:.4g}）")
            elif aligned and setup_id is None:
                emit("EARLY_SETUP", f"{tf} 均線多頭排列形成（MA30>MA45>MA60，擴散 {spread_pct}%）")

        # C. Low timeframe events (30M for Crypto, 1H for TW/US)
        if tf == low_tf:
            body = abs(c["close"] - c["open"])
            lower_wick = min(c["open"], c["close"]) - c["low"]
            near_ma = any(abs(c["low"] - m) / m <= float(ev_rules.get("pinNearMaPct", 1.0)) / 100.0 for m in (m30, m45, m60) if m > 0)
            is_pin = (c["close"] > c["open"]) and (body > 0) and (lower_wick >= float(ev_rules.get("pinLowerShadowBodyRatio", 2.0)) * body) and near_ma
            touched_ma_bounce = any(c["low"] <= m and c["close"] >= m for m in (m30, m45, m60)) and c["close"] > c["open"] and aligned

            if is_pin:
                emit("LTF_CONFIRMATION", f"{tf} 回踩均線收長下影針並轉強（收 {c['close']:.4g}）")
            elif touched_ma_bounce and (vol_ratio_20 is not None and vol_ratio_20 >= 1.5):
                emit("LTF_CONFIRMATION", f"{tf} 回踩均線放量轉強（均量 {vol_ratio_20}x）")
            elif aligned and (spread_pct is not None and spread_pct < 6.0):
                # Orderly higher-lows check across last 3 bars
                if closed[i]["low"] >= closed[i - 1]["low"] and closed[i - 1]["low"] >= closed[i - 2]["low"]:
                    emit("LTF_STRUCTURE", f"{tf} 有序緩步上行（均線擴散 {spread_pct}%）")

        history_rows.append({
            "market": market,
            "instrument_id": instrument_id,
            "display_symbol": disp,
            "timeframe": tf,
            "candle_close_time": close_iso,
            "scan_time": detected_iso,
            "grade": (existing_state or {}).get("current_grade"),
            "previous_grade": (existing_state or {}).get("previous_grade"),
            "breakout_time": breakout_time_iso,
            "low_pattern": (existing_state or {}).get("low_pattern"),
            "spread_pct": spread_pct,
            "dist_ma60_pct": dist_ma60_pct,
            "volume_ratio_prev": vol_ratio_prev,
            "volume_ratio_20avg": vol_ratio_20,
            "prior_high": round(prior_hi, 6),
            "base_low": breakout_low,
            "ohlcv_ref": {
                "open": c["open"],
                "high": c["high"],
                "low": c["low"],
                "close": c["close"],
                "volume": c["volume"],
                "ma30": round(m30, 6),
                "ma45": round(m45, 6),
                "ma60": round(m60, 6),
            },
            "features": {"aligned": aligned, "backfilled": backfilled},
            "data_quality": "LIVE_CANDLE",
            "rule_version": rule_version,
        })

    last_closed_iso = ms_to_utc_iso(int(closed[-1]["closeTime"]))
    updated_state = dict(existing_state) if existing_state else None
    if emitted_events:
        latest_ev = max(emitted_events, key=lambda e: (e["event_time"], e["priority_score"]))
        if updated_state is None:
            updated_state = {
                "instrument_id": instrument_id,
                "market": market,
                "display_symbol": disp,
                "high_tf": high_tf,
                "low_tf": low_tf,
                "current_setup_id": latest_ev["setup_id"],
                "current_grade": latest_ev["curr_grade"],
                "previous_grade": latest_ev["prev_grade"],
                "phase": "INVALIDATED" if latest_ev["validity_status"] == "INVALIDATED" else "BREAKOUT",
                "validity_status": latest_ev["validity_status"],
                "first_seen_at": emitted_events[0]["event_time"],
                "first_breakout_at": breakout_time_iso,
                "last_event_id": latest_ev["event_id"],
                "last_event_type": latest_ev["event_type"],
                "last_event_time": latest_ev["event_time"],
                "last_scan_time": detected_iso,
                "last_data_time": last_closed_iso,
                "seen_count": 1,
                "low_pattern": None,
                "spread_pct": latest_ev["payload"].get("spreadPct"),
                "dist_ma60_pct": latest_ev["payload"].get("distMa60Pct"),
                "reason_summary": latest_ev["reason"],
                "meta": None,
                "tv_link": f"https://www.tradingview.com/chart/?symbol={instrument_id}",
                "data_quality": "LIVE_CANDLE",
            }
        else:
            updated_state["current_setup_id"] = latest_ev["setup_id"]
            updated_state["validity_status"] = latest_ev["validity_status"]
            updated_state["last_event_id"] = latest_ev["event_id"]
            updated_state["last_event_type"] = latest_ev["event_type"]
            updated_state["last_event_time"] = latest_ev["event_time"]
            updated_state["last_scan_time"] = detected_iso
            updated_state["last_data_time"] = last_closed_iso
            updated_state["reason_summary"] = latest_ev["reason"]
            if breakout_time_iso:
                updated_state["first_breakout_at"] = breakout_time_iso

    return {
        "status": "OK",
        "events": emitted_events,
        "updated_state": updated_state,
        "last_closed_candle_time": last_closed_iso,
        "processed_bars": processed,
        "history_rows": history_rows,
    }


def _category_to_iso(cat_name: str) -> Optional[str]:
    """Parse legacy observation.json category names like '12-09 0800' or '12-05' into ISO+08:00."""
    s = (cat_name or "").strip()
    if not s:
        return None
    # e.g. '2026-12-17 2200｜Crypto'
    head = s.split("｜")[0].strip()
    parts = head.split()
    try:
        if len(parts) == 2 and len(parts[0]) == 10 and len(parts[1]) == 4:
            return f"{parts[0]}T{parts[1][:2]}:{parts[1][2:]}:00+08:00"
        if len(parts) == 2 and len(parts[0]) == 5 and len(parts[1]) == 4:
            return f"2026-{parts[0]}T{parts[1][:2]}:{parts[1][2:]}:00+08:00"
        if len(parts) == 1 and len(parts[0]) == 5 and "-" in parts[0]:
            return f"2026-{parts[0]}T20:00:00+08:00"
    except Exception:
        return None
    return None
