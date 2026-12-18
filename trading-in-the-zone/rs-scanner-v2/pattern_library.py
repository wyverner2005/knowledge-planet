#!/usr/bin/env python3
"""RS Scanner V2.2 — Precursor Pattern Library Engine (Zero-LLM Core Pipeline).

Strict guarantees:
1. Reuses existing tables (candles, scan_history, signal_events, symbol_state, scan_runs)
   and exact MA30/45/60 math from event_engine.py (never invents an incompatible indicator).
2. Stable deterministic case_id = case_<sha256(market|instrument_id|setup_id)[:16]>.
   Repeated scans of the same setup NEVER create duplicate cases.
3. Strict anti-lookahead dual-timeframe slicing: both high_tf and low_tf use the
   EXACT same as_of_time cutoff; any candle with closeTime > as_of_time is excluded.
4. Strict source integrity: Crypto Futures (BN-FUT) and Spot (BN-SPOT) are NEVER mixed
   or silently substituted! Missing/insufficient history is labeled INSUFFICIENT_DATA.
5. B -> S upgrade is stored as a tag & grade evolution, NEVER treated as an automatic
   "success" outcome. Success, failure (INVALIDATED), unconfirmed (NOT_CONFIRMED),
   pending (PENDING), and insufficient data (INSUFFICIENT_DATA) are strictly separated.
6. Retains failures, unconfirmed B-grades, and unselected control samples to avoid
   survivorship bias.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from db import ScannerDB
from event_engine import compute_ma, display_symbol_of
from market_calendar import (
    TZ_UTC,
    candle_close_time_ms,
    infer_market,
    load_rules_config,
    market_timeframes,
    ms_to_utc_iso,
    parse_iso_dt,
    to_utc_iso,
)

TAXONOMY_PATH = Path(__file__).resolve().parent / "pattern_taxonomy.json"
DEFAULT_STOCK_PROXY = "https://rs-stock-proxy.wyverner2005.workers.dev"

STAGE_ORDER = (
    "STAGE_1_EMERGING",
    "STAGE_2_BREAKOUT",
    "STAGE_3_CONFIRMATION",
    "STAGE_4_OUTCOME",
)


def load_taxonomy(path: Optional[Path] = None) -> Dict[str, Any]:
    with open(path or TAXONOMY_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def canonical_case_id(market: str, instrument_id: str, setup_id: str) -> str:
    raw = f"{market.strip().upper()}|{instrument_id.strip().upper()}|{setup_id.strip()}"
    return "case_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def canonical_snapshot_id(case_id: str, stage: str, as_of_time: str, snapshot_type: str) -> str:
    raw = f"{case_id}|{stage}|{as_of_time}|{snapshot_type}"
    return "snap_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def canonical_analysis_id(case_id: str, snapshot_id: Optional[str], analyst: str, model_version: str, rule_version: str, prompt_version: str) -> str:
    raw = f"{case_id}|{snapshot_id or 'case'}|{analyst}|{model_version}|{rule_version}|{prompt_version}"
    return "anl_" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def stable_json_hash(obj: Any) -> str:
    s = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]


def strict_crypto_source_of(instrument_id: str) -> str:
    """Distinguish Futures (.P) vs Spot explicitly — NEVER mix or fall back across them."""
    disp = display_symbol_of(instrument_id)
    return "BN-FUT" if disp.endswith(".P") else "BN-SPOT"


def fetch_strict_historical_candles(
    market: str,
    instrument_id: str,
    timeframe: str,
    limit: int = 300,
    stock_proxy_url: str = DEFAULT_STOCK_PROXY,
    timeout: float = 12.0,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Fetch OHLCV candles with STRICT exchange-source provenance (NO Futures->Spot fallback!)."""
    tf = timeframe.lower()
    disp = display_symbol_of(instrument_id)

    if market == "CRYPTO":
        expected_src = strict_crypto_source_of(instrument_id)
        api_sym = disp[:-2] if disp.endswith(".P") else disp
        # Strictly query ONLY the matching market (Futures for .P, Spot for non-.P)!
        url = (
            f"https://fapi.binance.com/fapi/v1/klines?symbol={urllib.parse.quote(api_sym)}&interval={tf}&limit={limit}"
            if expected_src == "BN-FUT"
            else f"https://api.binance.com/api/v3/klines?symbol={urllib.parse.quote(api_sym)}&interval={tf}&limit={limit}"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "RS-PatternLibrary-v2.2"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = json.loads(resp.read().decode("utf-8"))
        if not isinstance(raw, list) or not raw:
            raise ValueError(f"Empty {expected_src} klines for {instrument_id} {timeframe}")
        candles = []
        for k in raw:
            open_ms = int(k[0])
            close_ms = int(k[6]) + 1 if len(k) > 6 else candle_close_time_ms("CRYPTO", timeframe, open_ms)
            candles.append({
                "time": open_ms,
                "closeTime": close_ms,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
                "quoteVolume": float(k[7]) if len(k) > 7 else float(k[4]) * float(k[5]),
            })
        meta_info = {
            "exchange_source": expected_src,
            "timezone": "UTC",
            "session": "24/7",
            "price_adjustment": "UNADJUSTED",
        }
        return candles, meta_info

    # TW / US via Stock Proxy
    exchange = instrument_id.split(":", 1)[0] if ":" in instrument_id else ("TWSE" if market == "TW" else "US")
    if market == "TW":
        yahoo_sym = f"{disp}{'.TWO' if exchange == 'TPEX' else '.TW'}"
        tz_name, session = "Asia/Taipei", "09:00-13:30"
    else:
        yahoo_sym = disp.replace(".", "-")
        tz_name, session = "America/New_York", "09:30-16:00"

    url = f"{stock_proxy_url.rstrip('/')}/?symbol={urllib.parse.quote(yahoo_sym)}&interval={urllib.parse.quote(tf)}"
    req = urllib.request.Request(url, headers={"User-Agent": "RS-PatternLibrary-v2.2"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not isinstance(data, dict) or not data.get("ok") or not isinstance(data.get("candles"), list):
        raise ValueError(f"Stock proxy failed for {instrument_id} {timeframe}")

    candles = []
    for c in data["candles"]:
        open_ms = int(c["time"])
        close_ms = int(c.get("closeTime") or candle_close_time_ms(market, timeframe, open_ms))
        candles.append({
            "time": open_ms,
            "closeTime": close_ms,
            "open": float(c["open"]),
            "high": float(c["high"]),
            "low": float(c["low"]),
            "close": float(c["close"]),
            "volume": float(c.get("volume") or 0.0),
            "quoteVolume": float(c.get("quoteVolume") or float(c["close"]) * float(c.get("volume") or 0.0)),
        })
    meta_info = {
        "exchange_source": data.get("market") or exchange,
        "timezone": data.get("timezone") or tz_name,
        "session": session,
        "price_adjustment": "SPLIT_ADJUSTED_YAHOO",
    }
    return candles, meta_info


def slice_candles_as_of(
    candles: List[Dict[str, Any]],
    as_of_ms: int,
    market: str,
    timeframe: str,
) -> List[Dict[str, Any]]:
    """STRICT anti-lookahead slicer: include ONLY candles whose closeTime <= as_of_ms."""
    out = []
    for c in sorted(candles or [], key=lambda x: int(x["time"])):
        open_ms = int(c["time"])
        close_ms = int(c.get("closeTime") or candle_close_time_ms(market, timeframe, open_ms))
        if close_ms <= as_of_ms:
            cc = dict(c)
            cc["closeTime"] = close_ms
            if "quoteVolume" not in cc or cc["quoteVolume"] is None:
                cc["quoteVolume"] = float(cc["close"]) * float(cc.get("volume", 0.0))
            out.append(cc)
    return out


def compute_as_of_features(
    closed_candles: List[Dict[str, Any]],
    ma_type: str = "SMA",
    warmup_bars: int = 65,
) -> Dict[str, Any]:
    """Compute MA30/45/60, spreadPct, distMa60Pct, and key levels strictly from candles <= as_of_time."""
    n = len(closed_candles)
    if n < warmup_bars:
        return {
            "sufficientWarmup": False,
            "barCount": n,
            "requiredWarmup": warmup_bars,
        }
    closes = [float(c["close"]) for c in closed_candles]
    qvols = [float(c.get("quoteVolume") or 0.0) for c in closed_candles]
    ma30 = compute_ma(closes, 30, ma_type)
    ma45 = compute_ma(closes, 45, ma_type)
    ma60 = compute_ma(closes, 60, ma_type)
    vol_ma20 = compute_ma(qvols, 20, "SMA")

    last = closed_candles[-1]
    m30, m45, m60 = ma30[-1], ma45[-1], ma60[-1]
    prior20 = closed_candles[-21:-1] if n >= 21 else closed_candles[:-1]
    prior_high = max(float(x["high"]) for x in prior20) if prior20 else float(last["high"])
    prior_low = min(float(x["low"]) for x in prior20) if prior20 else float(last["low"])
    spread_pct = round(((m30 - m60) / m60) * 100.0, 2) if (m30 is not None and m60 and m60 > 0) else None
    dist_ma60_pct = round(((float(last["close"]) - m60) / m60) * 100.0, 2) if (m60 and m60 > 0) else None
    vol_ratio_20 = round(qvols[-1] / vol_ma20[-2], 2) if (n >= 22 and vol_ma20[-2] and vol_ma20[-2] > 0) else None
    ma_aligned = bool(m30 is not None and m45 is not None and m60 is not None and m30 > m45 > m60 and float(last["close"]) > m30)

    return {
        "sufficientWarmup": True,
        "barCount": n,
        "maType": ma_type,
        "close": round(float(last["close"]), 6),
        "ma30": round(m30, 6) if m30 is not None else None,
        "ma45": round(m45, 6) if m45 is not None else None,
        "ma60": round(m60, 6) if m60 is not None else None,
        "maAligned": ma_aligned,
        "spreadPct": spread_pct,
        "distMa60Pct": dist_ma60_pct,
        "volRatio20": vol_ratio_20,
        "prior20High": round(prior_high, 6),
        "prior20Low": round(prior_low, 6),
        "lastCloseTime": ms_to_utc_iso(int(last["closeTime"])),
    }


def evaluate_case_outcome(
    market: str,
    events: List[Dict[str, Any]],
    high_candles: List[Dict[str, Any]],
    low_candles: List[Dict[str, Any]],
    eval_start_iso: str,
    breakout_level: Optional[float],
    base_low: Optional[float],
    meta: Optional[Dict[str, Any]] = None,
    now_utc: Optional[datetime] = None,
    evaluation_rule_version: str = "outcome_v2.2.0",
) -> Dict[str, Any]:
    """Deterministic, versioned outcome evaluator.

    CRITICAL RULES (Section 11):
    - B -> S upgrade ONLY represents scanner grade evolution, NOT a guaranteed success!
    - Cannot judge success solely from raw subsequent price rise.
    - Separates INVALIDATED (structure breakdown / false breakout) from NOT_CONFIRMED (B-grade unconfirmed).
    - Marks INSUFFICIENT_DATA when candles are missing or observation window has no post-setup bars.
    """
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    start_dt = parse_iso_dt(eval_start_iso) or now_dt
    start_ms = int(start_dt.timestamp() * 1000)

    b_to_s = any(
        e.get("event_type") == "GRADE_UPGRADE" and e.get("prev_grade") == "B" and e.get("curr_grade") == "S"
        for e in events
    ) or bool(meta and meta.get("previousGrade") == "B" and meta.get("grade") == "S")

    has_confirm_event = any(
        e.get("event_type") in ("LTF_CONFIRMATION", "HTF_RETEST")
        for e in events
    )
    has_invalid_event = any(e.get("event_type") == "INVALIDATED" for e in events)

    # Filter post-detection closed candles on high_tf and low_tf
    post_high = [c for c in high_candles if int(c.get("closeTime") or 0) > start_ms]
    post_low = [c for c in low_candles if int(c.get("closeTime") or 0) > start_ms]
    eval_candles = post_low if post_low else post_high

    # Observation horizon threshold: Crypto 48h, Stocks 5 trading days (~120h)
    horizon_hours = 48.0 if market == "CRYPTO" else 120.0
    elapsed_hours = max(0.0, (now_dt - start_dt.astimezone(TZ_UTC)).total_seconds() / 3600.0)

    # Case A: We have full OHLCV candles after eval_start -> compute exact structural outcome + MFE/MAE
    if len(eval_candles) >= 3 and len(high_candles) >= 65:
        ref_entry = breakout_level or float(eval_candles[0]["open"])
        if ref_entry <= 0:
            ref_entry = float(eval_candles[0]["close"])

        # Compute MA60 on full high_candles for structural breakdown check
        h_closes = [float(c["close"]) for c in high_candles]
        h_ma60 = compute_ma(h_closes, 60, "SMA")
        h_ma30 = compute_ma(h_closes, 30, "SMA")
        h_ma45 = compute_ma(h_closes, 45, "SMA")

        max_high = max(float(c["high"]) for c in eval_candles)
        min_low = min(float(c["low"]) for c in eval_candles)
        mfe = round(((max_high - ref_entry) / ref_entry) * 100.0, 2)
        mae = round(((min_low - ref_entry) / ref_entry) * 100.0, 2)

        # Structural invalidation check on post-start high_tf bars
        below_ma60_streak = 0
        invalidated_ms: Optional[int] = None
        false_breakout = False
        inv_floor = (base_low * 0.995) if (base_low and base_low > 0) else None

        post_idx_list = [idx for idx, c in enumerate(high_candles) if int(c.get("closeTime") or 0) > start_ms]
        for step_num, idx in enumerate(post_idx_list):
            c = high_candles[idx]
            m60 = h_ma60[idx]
            if m60 is not None and float(c["close"]) < m60:
                below_ma60_streak += 1
            else:
                below_ma60_streak = 0
            # False breakout: within first 4 HTF bars closes decisively (>1.5%) back below breakout_level
            if step_num < 4 and breakout_level and float(c["close"]) < breakout_level * 0.985:
                false_breakout = True
                invalidated_ms = int(c["closeTime"])
                break
            if below_ma60_streak >= 2 or (inv_floor is not None and float(c["close"]) < inv_floor):
                invalidated_ms = int(c["closeTime"])
                break

        # Structural confirmation time
        conf_events = sorted(
            [e for e in events if e.get("event_type") in ("LTF_CONFIRMATION", "HTF_RETEST")],
            key=lambda x: str(x.get("event_time") or ""),
        )
        conf_dt = parse_iso_dt(conf_events[0]["event_time"]) if conf_events else None
        time_to_conf = (
            max(0, int((conf_dt.astimezone(TZ_UTC) - start_dt.astimezone(TZ_UTC)).total_seconds() // 60))
            if conf_dt
            else None
        )
        time_to_inv = (
            max(0, int((invalidated_ms - start_ms) // 60000))
            if invalidated_ms is not None
            else None
        )

        # Check structural continuation (still above MA30 > MA45 > MA60 on last bar, confirmed, never invalidated, MFE >= 4%)
        last_h_idx = len(high_candles) - 1
        end_aligned = bool(
            h_ma30[last_h_idx] is not None
            and h_ma45[last_h_idx] is not None
            and h_ma60[last_h_idx] is not None
            and h_ma30[last_h_idx] > h_ma45[last_h_idx] > h_ma60[last_h_idx]
            and float(high_candles[last_h_idx]["close"]) > h_ma45[last_h_idx]
        )

        struct_confirmed = bool(has_confirm_event and (invalidated_ms is None or (conf_dt and int(conf_dt.timestamp() * 1000) < invalidated_ms)))
        struct_invalidated = bool(invalidated_ms is not None or has_invalid_event)

        if struct_invalidated:
            status = "INVALIDATED"
        elif struct_confirmed and end_aligned and mfe >= 4.0 and len(post_high) >= 3:
            status = "CONTINUED"
        elif struct_confirmed:
            status = "CONFIRMED"
        elif elapsed_hours >= horizon_hours or len(post_high) >= (12 if market == "CRYPTO" else 5):
            # Observation window closed without structural confirmation -> NOT_CONFIRMED (distinct from INVALIDATED!)
            status = "NOT_CONFIRMED"
        else:
            status = "PENDING"

        return {
            "evaluation_rule_version": evaluation_rule_version,
            "evaluation_start_time": to_utc_iso(start_dt),
            "evaluation_end_time": ms_to_utc_iso(int(eval_candles[-1]["closeTime"])),
            "outcome_status": status,
            "structure_confirmed": 1 if struct_confirmed else 0,
            "structure_invalidated": 1 if struct_invalidated else 0,
            "mfe": mfe,
            "mae": mae,
            "time_to_confirmation": time_to_conf,
            "time_to_invalidation": time_to_inv,
            "outcome_metrics": {
                "bToSUpgraded": b_to_s,
                "falseBreakout": false_breakout,
                "endAligned": end_aligned,
                "postHighBars": len(post_high),
                "postLowBars": len(post_low),
                "note": "B→S 僅記為評級演變，結果狀態嚴格依結構確認／延續／失效／未確認判定。",
            },
        }

    # Case B: No post-setup OHLCV candles archived yet -> NEVER fabricate MFE/MAE or success!
    # Derive conservative status strictly from verified observation events (and mark INSUFFICIENT_DATA / PENDING / NOT_CONFIRMED).
    if not events or all(e.get("data_quality") == "LEGACY_NO_META_APPEARANCE" for e in events):
        return {
            "evaluation_rule_version": evaluation_rule_version,
            "evaluation_start_time": to_utc_iso(start_dt),
            "evaluation_end_time": None,
            "outcome_status": "INSUFFICIENT_DATA",
            "structure_confirmed": 0,
            "structure_invalidated": 0,
            "mfe": None,
            "mae": None,
            "time_to_confirmation": None,
            "time_to_invalidation": None,
            "outcome_metrics": {
                "bToSUpgraded": False,
                "reason": "缺少原始 symbolMeta 與歷史 K 線，不補造結果判定。",
            },
        }

    # Check if only B-grade persisted past observation horizon with NO confirmation events
    grades_seen = [e.get("curr_grade") for e in events if e.get("curr_grade")]
    downgraded = any(e.get("event_type") == "GRADE_DOWNGRADE" for e in events)
    waiting_list = (meta or {}).get("waiting") or []

    if has_invalid_event:
        status = "INVALIDATED"
    elif has_confirm_event:
        # Confirmed structurally in scanner metadata, awaiting candle archive for CONTINUED/MFE verification
        status = "CONFIRMED"
    elif (not has_confirm_event) and (elapsed_hours >= horizon_hours) and ("S" not in grades_seen or downgraded):
        status = "NOT_CONFIRMED"
    else:
        status = "PENDING"

    conf_events = sorted(
        [e for e in events if e.get("event_type") in ("LTF_CONFIRMATION", "HTF_RETEST")],
        key=lambda x: str(x.get("event_time") or ""),
    )
    conf_dt = parse_iso_dt(conf_events[0]["event_time"]) if conf_events else None
    time_to_conf = (
        max(0, int((conf_dt.astimezone(TZ_UTC) - start_dt.astimezone(TZ_UTC)).total_seconds() // 60))
        if conf_dt
        else None
    )

    return {
        "evaluation_rule_version": evaluation_rule_version,
        "evaluation_start_time": to_utc_iso(start_dt),
        "evaluation_end_time": None,
        "outcome_status": status,
        "structure_confirmed": 1 if has_confirm_event else 0,
        "structure_invalidated": 1 if has_invalid_event else 0,
        "mfe": None,
        "mae": None,
        "time_to_confirmation": time_to_conf,
        "time_to_invalidation": None,
        "outcome_metrics": {
            "bToSUpgraded": b_to_s,
            "downgraded": downgraded,
            "waitingCount": len(waiting_list),
            "candlesArchived": False,
            "note": "尚無完整後續歷史 K 線存檔，不補造 MFE/MAE；B→S 評級升級不等同於結構延續成功。",
        },
    }


def classify_pattern_tags(
    meta: Optional[Dict[str, Any]],
    events: List[Dict[str, Any]],
    outcome: Dict[str, Any],
    precursor_features: Optional[Dict[str, Any]] = None,
) -> List[str]:
    """Pure Python rule-based multi-tag classifier for initial taxonomy A..K (0 LLM tokens!)."""
    tags: List[str] = []
    ev_types = {e.get("event_type") for e in events}
    m = meta or {}
    conf = list(m.get("confirmation") or [])
    feats = list(m.get("lowFeatures") or [])
    low_pattern = str(m.get("lowPattern") or "")
    spread_pct = m.get("spreadPct")
    if spread_pct is None and precursor_features:
        spread_pct = precursor_features.get("spreadPct")
    vol20 = m.get("volumeRatio20Avg")
    if vol20 is None and precursor_features:
        vol20 = precursor_features.get("volRatio20")

    # A. 盤整突破前夕
    if "EARLY_SETUP" in ev_types or "FIRST_SEEN" in ev_types:
        if (m.get("distMa60Pct") is None or float(m["distMa60Pct"]) <= 12.0) and ("HTF_BREAKOUT" in ev_types or "EARLY_SETUP" in ev_types):
            tags.append("A_PRE_BREAKOUT_CONSOLIDATION")

    # B. 均線收斂轉發散
    if (isinstance(spread_pct, (int, float)) and spread_pct <= 4.5) or ("均線未過度擴散" in feats):
        tags.append("B_MA_CONVERGENCE_TO_EXPANSION")

    # C. 突破後第一次回踩
    if "HTF_RETEST" in ev_types or any("回測" in c or "回踩" in c for c in conf):
        tags.append("C_FIRST_PULLBACK_AFTER_BREAKOUT")

    # D. 均線等距緩步上行
    if "LTF_STRUCTURE" in ev_types or ("緩步" in low_pattern) or ("非垂直急拉" in feats and "低點墊高" in feats):
        tags.append("D_ORDERLY_MA_UPTREND")

    # E. B -> S 結構升級
    if (outcome.get("outcome_metrics") or {}).get("bToSUpgraded"):
        tags.append("E_B_TO_S_UPGRADE")

    # F. 縮量回檔後重新轉強
    if ("縮量回檔" in low_pattern) or ("上漲量大於回檔量" in feats and any("轉強" in c for c in conf)):
        tags.append("F_LOW_VOL_PULLBACK_RESUMPTION")

    # G. 回踩收針
    if any("收針" in c for c in conf) or any("收針" in str(e.get("reason") or "") for e in events):
        tags.append("G_PULLBACK_PIN_BAR")

    # H. 突兀量與趨勢結構
    if isinstance(vol20, (int, float)) and vol20 >= 2.5 and ("HTF_BREAKOUT" in ev_types or "MA30>MA45>MA60" in feats):
        tags.append("H_SUDDEN_VOL_TREND_STRUCTURE")

    # I. 假突破 vs J. 結構破壞 vs K. B級未能完成確認 (strictly separated!)
    out_status = outcome.get("outcome_status")
    if out_status == "INVALIDATED":
        if (outcome.get("outcome_metrics") or {}).get("falseBreakout"):
            tags.append("I_FALSE_BREAKOUT")
        else:
            tags.append("J_STRUCTURE_BREAKDOWN")
    elif out_status == "NOT_CONFIRMED":
        tags.append("K_B_GRADE_UNCONFIRMED")

    # Deduplicate preserving order
    seen = set()
    return [t for t in tags if not (t in seen or seen.add(t))]


def _upsert_case_bundle(
    db: ScannerDB,
    case_row: Dict[str, Any],
    snapshots: List[Dict[str, Any]],
    outcome_row: Dict[str, Any],
    analyses: List[Dict[str, Any]],
    case_candles: Optional[List[Dict[str, Any]]] = None,
) -> Tuple[bool, int]:
    """Atomically upsert one pattern case, its snapshots, archived candles, outcome, and analyses."""
    now_iso = to_utc_iso(datetime.now(TZ_UTC))
    with db.conn:
        exists = db.conn.execute(
            "SELECT created_at FROM pattern_cases WHERE case_id = ?",
            (case_row["case_id"],),
        ).fetchone()
        created_at = exists["created_at"] if exists else now_iso

        db.conn.execute(
            """
            INSERT INTO pattern_cases (
              case_id, instrument_id, display_symbol, market, setup_id,
              high_tf, low_tf, pattern_tags_json, taxonomy_version, source_event_id,
              first_detected_at, rule_version, data_quality, is_sample_data,
              is_control_sample, research_status, outcome_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(case_id) DO UPDATE SET
              pattern_tags_json = excluded.pattern_tags_json,
              taxonomy_version = excluded.taxonomy_version,
              data_quality = excluded.data_quality,
              is_sample_data = excluded.is_sample_data,
              is_control_sample = excluded.is_control_sample,
              outcome_status = excluded.outcome_status,
              updated_at = excluded.updated_at
            """,
            (
                case_row["case_id"], case_row["instrument_id"], case_row["display_symbol"],
                case_row["market"], case_row["setup_id"], case_row["high_tf"], case_row["low_tf"],
                json.dumps(case_row["pattern_tags"], ensure_ascii=False),
                case_row.get("taxonomy_version", "2.2.0"),
                case_row.get("source_event_id"), case_row["first_detected_at"],
                case_row["rule_version"], case_row["data_quality"],
                1 if case_row.get("is_sample_data") else 0,
                1 if case_row.get("is_control_sample") else 0,
                case_row.get("research_status", "NEW"),
                case_row["outcome_status"], created_at, now_iso,
            ),
        )

        snaps_written = 0
        snap_id_remap: Dict[str, str] = {}
        for snap in snapshots:
            db.conn.execute(
                """
                INSERT INTO pattern_snapshots (
                  snapshot_id, case_id, stage, as_of_time,
                  high_tf_candle_ref, low_tf_candle_ref, original_grade, previous_grade,
                  key_levels_json, features_json, data_source, snapshot_type, snapshot_hash, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(case_id, stage) DO UPDATE SET
                  as_of_time = excluded.as_of_time,
                  high_tf_candle_ref = excluded.high_tf_candle_ref,
                  low_tf_candle_ref = excluded.low_tf_candle_ref,
                  original_grade = COALESCE(excluded.original_grade, pattern_snapshots.original_grade),
                  previous_grade = COALESCE(excluded.previous_grade, pattern_snapshots.previous_grade),
                  key_levels_json = excluded.key_levels_json,
                  features_json = excluded.features_json,
                  data_source = excluded.data_source,
                  snapshot_hash = excluded.snapshot_hash
                """,
                (
                    snap["snapshot_id"], case_row["case_id"], snap["stage"], snap["as_of_time"],
                    json.dumps(snap.get("high_tf_candle_ref"), ensure_ascii=False) if snap.get("high_tf_candle_ref") else None,
                    json.dumps(snap.get("low_tf_candle_ref"), ensure_ascii=False) if snap.get("low_tf_candle_ref") else None,
                    snap.get("original_grade"), snap.get("previous_grade"),
                    json.dumps(snap.get("key_levels") or {}, ensure_ascii=False),
                    json.dumps(snap.get("features") or {}, ensure_ascii=False),
                    snap["data_source"], snap["snapshot_type"], snap["snapshot_hash"], now_iso,
                ),
            )
            actual_row = db.conn.execute(
                "SELECT snapshot_id FROM pattern_snapshots WHERE case_id = ? AND stage = ?",
                (case_row["case_id"], snap["stage"]),
            ).fetchone()
            if actual_row:
                snap_id_remap[snap["snapshot_id"]] = actual_row["snapshot_id"]
            snaps_written += 1

        if case_candles:
            for c in case_candles:
                db.conn.execute(
                    """
                    INSERT OR IGNORE INTO pattern_case_candles (
                      case_id, timeframe, exchange_source, open_time_ms, close_time_ms,
                      open, high, low, close, volume, quote_volume, data_source, timezone, price_adjustment, archived_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        case_row["case_id"], c["timeframe"], c["exchange_source"],
                        int(c["time"]), int(c["closeTime"]),
                        float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"]),
                        float(c["volume"]), float(c.get("quoteVolume") or 0.0),
                        c.get("data_source", "RECONSTRUCTED_HISTORY"),
                        c.get("timezone", "UTC"), c.get("price_adjustment", "UNADJUSTED"), now_iso,
                    ),
                )

        db.conn.execute(
            """
            INSERT INTO pattern_outcomes (
              case_id, evaluation_rule_version, evaluation_start_time, evaluation_end_time,
              outcome_status, structure_confirmed, structure_invalidated,
              mfe, mae, time_to_confirmation, time_to_invalidation, outcome_metrics_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(case_id, evaluation_rule_version) DO UPDATE SET
              evaluation_end_time = excluded.evaluation_end_time,
              outcome_status = excluded.outcome_status,
              structure_confirmed = excluded.structure_confirmed,
              structure_invalidated = excluded.structure_invalidated,
              mfe = excluded.mfe,
              mae = excluded.mae,
              time_to_confirmation = excluded.time_to_confirmation,
              time_to_invalidation = excluded.time_to_invalidation,
              outcome_metrics_json = excluded.outcome_metrics_json,
              updated_at = excluded.updated_at
            """,
            (
                case_row["case_id"], outcome_row["evaluation_rule_version"],
                outcome_row["evaluation_start_time"], outcome_row.get("evaluation_end_time"),
                outcome_row["outcome_status"], outcome_row["structure_confirmed"], outcome_row["structure_invalidated"],
                outcome_row.get("mfe"), outcome_row.get("mae"),
                outcome_row.get("time_to_confirmation"), outcome_row.get("time_to_invalidation"),
                json.dumps(outcome_row.get("outcome_metrics") or {}, ensure_ascii=False), now_iso,
            ),
        )

        # Analyses: INSERT OR IGNORE so historical versions are NEVER overwritten!
        for anl in analyses:
            resolved_snap_id = snap_id_remap.get(anl.get("snapshot_id"), anl.get("snapshot_id")) if anl.get("snapshot_id") else None
            db.conn.execute(
                """
                INSERT OR IGNORE INTO pattern_analyses (
                  analysis_id, case_id, snapshot_id, analyst, model_version, rule_version,
                  key_levels_json, pattern_features_json, reasoning_summary, confidence,
                  prompt_version, token_usage, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    anl["analysis_id"], case_row["case_id"], resolved_snap_id,
                    anl["analyst"], anl.get("model_version", "deterministic"), anl["rule_version"],
                    json.dumps(anl.get("key_levels") or {}, ensure_ascii=False),
                    json.dumps(anl.get("pattern_features") or {}, ensure_ascii=False),
                    anl.get("reasoning_summary", ""), anl.get("confidence"),
                    anl.get("prompt_version", "none"),
                    json.dumps(anl.get("token_usage") or {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}, ensure_ascii=False),
                    anl.get("status", "OK"), now_iso,
                ),
            )
    return (exists is None), snaps_written


def build_cases_from_db(
    db: ScannerDB,
    candle_fetcher: Optional[Callable[[str, str, str, int], Tuple[List[Dict[str, Any]], Dict[str, Any]]]] = None,
    fetch_live: bool = False,
    max_live_fetch: int = 12,
    now_utc: Optional[datetime] = None,
    rules_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Generate/update deduplicated pattern_cases from existing SQLite signal_events + symbol_state + candles."""
    cfg = load_rules_config(rules_path)
    tax = load_taxonomy()
    rule_version = cfg.get("ruleVersion", "rs_v2.0.0")
    eval_rule_ver = tax.get("evaluationRuleVersion", "outcome_v2.2.0")
    tax_ver = tax.get("taxonomyVersion", "2.2.0")
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)

    # Group signal_events by (market, instrument_id, setup_id)
    ev_rows = db.conn.execute(
        """
        SELECT * FROM signal_events
        ORDER BY event_time ASC
        """
    ).fetchall()

    grouped: Dict[Tuple[str, str, str], List[Dict[str, Any]]] = {}
    for r in ev_rows:
        d = dict(r)
        d["backfilled"] = bool(d["backfilled"])
        d["payload"] = json.loads(d.pop("payload_json") or "{}")
        key = (d["market"], d["instrument_id"], d["setup_id"])
        grouped.setdefault(key, []).append(d)

    # Load symbol_state lookup
    st_rows = db.conn.execute("SELECT * FROM symbol_state").fetchall()
    states_by_inst = {}
    for r in st_rows:
        d = dict(r)
        d["meta"] = json.loads(d.pop("meta_json") or "null")
        states_by_inst[d["instrument_id"]] = d

    cases_created = 0
    cases_updated = 0
    snapshots_written = 0
    live_fetches_used = 0
    live_fetch_errors = 0

    for (market, inst_id, setup_id), evs in grouped.items():
        case_id = canonical_case_id(market, inst_id, setup_id)
        high_tf, low_tf = market_timeframes(market)
        disp = display_symbol_of(inst_id)
        st = states_by_inst.get(inst_id) or {}
        meta = st.get("meta") if isinstance(st.get("meta"), dict) else None

        # Pull any already-stored candles in SQLite `candles` or `pattern_case_candles`
        high_candles = _load_db_candles(db, case_id, market, inst_id, high_tf)
        low_candles = _load_db_candles(db, case_id, market, inst_id, low_tf)
        high_src_meta = {"exchange_source": strict_crypto_source_of(inst_id) if market == "CRYPTO" else (inst_id.split(":")[0] if ":" in inst_id else market), "timezone": "UTC" if market == "CRYPTO" else ("Asia/Taipei" if market == "TW" else "America/New_York"), "price_adjustment": "UNADJUSTED"}
        low_src_meta = dict(high_src_meta)

        # Optional live fetch for rich dual-timeframe history (strictly matching source, NO Futures->Spot fallback!)
        if fetch_live and (not high_candles or not low_candles) and live_fetches_used < max_live_fetch:
            fn = candle_fetcher or (lambda m, s, tf, lim: fetch_strict_historical_candles(m, s, tf, lim))
            try:
                high_candles, high_src_meta = fn(market, inst_id, high_tf, 260)
                low_candles, low_src_meta = fn(market, inst_id, low_tf, 300)
                live_fetches_used += 1
            except Exception:
                live_fetch_errors += 1

        # Determine chronological stage anchor times (each stage is OPTIONAL!)
        first_ev = evs[0]
        bo_evs = [e for e in evs if e["event_type"] in ("HTF_BREAKOUT", "NEW_SETUP")]
        conf_evs = [e for e in evs if e["event_type"] in ("LTF_CONFIRMATION", "HTF_RETEST", "GRADE_UPGRADE")]
        emerge_evs = [e for e in evs if e["event_type"] in ("FIRST_SEEN", "EARLY_SETUP", "LTF_STRUCTURE")]

        bo_dt = parse_iso_dt(bo_evs[0]["event_time"]) if bo_evs else None
        first_dt = parse_iso_dt(first_ev["event_time"]) or now_dt
        conf_dt = parse_iso_dt(conf_evs[-1]["event_time"]) if conf_evs else None

        # Key levels from original scan metadata
        kl_meta = (meta or {}).get("keyLevel") or {}
        prior_high = kl_meta.get("prior_high") or (meta or {}).get("priorHigh")
        bo_low = kl_meta.get("breakout_low") or (meta or {}).get("baseLow")
        base_levels = {
            "consolidation_high": prior_high,
            "breakout_level": prior_high,
            "retest_support": bo_low,
            "invalidation_level": (meta or {}).get("baseLow") or bo_low,
        }
        base_levels = {k: v for k, v in base_levels.items() if v is not None}

        # Evaluate versioned outcome (strictly decoupled from B->S grade!)
        eval_start_iso = to_utc_iso(bo_dt or first_dt)
        outcome = evaluate_case_outcome(
            market=market,
            events=evs,
            high_candles=high_candles,
            low_candles=low_candles,
            eval_start_iso=eval_start_iso,
            breakout_level=prior_high,
            base_low=bo_low,
            meta=meta,
            now_utc=now_dt,
            evaluation_rule_version=eval_rule_ver,
        )

        # Build up to 4 optional stage snapshots (single shared as_of_time per stage!)
        stage_candidates: List[Tuple[str, str, Optional[datetime], Optional[Dict[str, Any]]]] = []
        # Stage 1: Emerging (if breakout exists, 2 HTF bars before breakout when candles exist, else first_seen)
        if bo_dt and high_candles:
            step_h = 4 if market == "CRYPTO" else 24
            s1_dt = bo_dt - timedelta(hours=step_h * 2)
            stage_candidates.append(("STAGE_1_EMERGING", "PRECURSOR", s1_dt, emerge_evs[0] if emerge_evs else None))
        elif emerge_evs:
            stage_candidates.append(("STAGE_1_EMERGING", "PRECURSOR", parse_iso_dt(emerge_evs[0]["event_time"]), emerge_evs[0]))

        # Stage 2: Breakout
        if bo_dt:
            stage_candidates.append(("STAGE_2_BREAKOUT", "PRECURSOR", bo_dt, bo_evs[0]))

        # Stage 3: Low-TF Confirmation / B->S Upgrade
        if conf_dt:
            stage_candidates.append(("STAGE_3_CONFIRMATION", "MILESTONE", conf_dt, conf_evs[-1]))

        # Stage 4: Outcome (only if post-detection candles or terminal outcome exists)
        if outcome.get("evaluation_end_time"):
            stage_candidates.append(("STAGE_4_OUTCOME", "OUTCOME", parse_iso_dt(outcome["evaluation_end_time"]), evs[-1]))
        elif outcome["outcome_status"] in ("INVALIDATED", "NOT_CONFIRMED"):
            stage_candidates.append(("STAGE_4_OUTCOME", "OUTCOME", parse_iso_dt(evs[-1]["event_time"]), evs[-1]))

        snapshots: List[Dict[str, Any]] = []
        precursor_feats: Optional[Dict[str, Any]] = None
        has_any_candles = bool(high_candles or low_candles)
        is_legacy_only = all(e.get("data_quality") == "LEGACY_NO_META_APPEARANCE" for e in evs)

        for stage_name, snap_type, as_of_dt, src_ev in stage_candidates:
            if as_of_dt is None:
                continue
            as_of_utc = as_of_dt.astimezone(TZ_UTC)
            as_of_ms = int(as_of_utc.timestamp() * 1000)
            as_of_iso = to_utc_iso(as_of_utc)

            h_slice = slice_candles_as_of(high_candles, as_of_ms, market, high_tf)
            l_slice = slice_candles_as_of(low_candles, as_of_ms, market, low_tf)
            h_feat = compute_as_of_features(h_slice)
            l_feat = compute_as_of_features(l_slice)

            if is_legacy_only and not h_slice and not l_slice:
                d_src = "INSUFFICIENT_DATA"
            elif src_ev and src_ev.get("data_quality") == "KNOWN_META_SAMPLE" and not has_any_candles:
                d_src = "ORIGINAL_SCAN"
            elif has_any_candles and (h_feat.get("sufficientWarmup") or l_feat.get("sufficientWarmup")):
                d_src = "ORIGINAL_SCAN" if (src_ev and src_ev.get("data_quality") == "KNOWN_META_SAMPLE" and stage_name != "STAGE_1_EMERGING") else "RECONSTRUCTED_HISTORY"
            else:
                d_src = "INSUFFICIENT_DATA"

            if precursor_feats is None and stage_name in ("STAGE_1_EMERGING", "STAGE_2_BREAKOUT"):
                precursor_feats = h_feat if h_feat.get("sufficientWarmup") else None

            h_ref = {
                **high_src_meta,
                "instrument_id": inst_id,
                "timeframe": high_tf,
                "bar_count": len(h_slice),
                "last_close_ms": int(h_slice[-1]["closeTime"]) if h_slice else None,
            }
            l_ref = {
                **low_src_meta,
                "instrument_id": inst_id,
                "timeframe": low_tf,
                "bar_count": len(l_slice),
                "last_close_ms": int(l_slice[-1]["closeTime"]) if l_slice else None,
            }
            snap_features = {
                "highTf": h_feat,
                "lowTf": l_feat,
                "lowPattern": (meta or {}).get("lowPattern") if stage_name in ("STAGE_2_BREAKOUT", "STAGE_3_CONFIRMATION") else None,
                "confirmation": (meta or {}).get("confirmation") if stage_name == "STAGE_3_CONFIRMATION" else [],
                "waiting": (meta or {}).get("waiting") if stage_name in ("STAGE_2_BREAKOUT", "STAGE_3_CONFIRMATION") else [],
            }
            snap_id = canonical_snapshot_id(case_id, stage_name, as_of_iso, snap_type)
            snap_hash = stable_json_hash({"as_of": as_of_iso, "h_ref": h_ref, "l_ref": l_ref, "kl": base_levels, "src": d_src})
            snapshots.append({
                "snapshot_id": snap_id,
                "stage": stage_name,
                "as_of_time": as_of_iso,
                "high_tf_candle_ref": h_ref,
                "low_tf_candle_ref": l_ref,
                "original_grade": (src_ev.get("curr_grade") if src_ev else None),
                "previous_grade": (src_ev.get("prev_grade") if src_ev else None),
                "key_levels": base_levels,
                "features": snap_features,
                "data_source": d_src,
                "snapshot_type": snap_type,
                "snapshot_hash": snap_hash,
            })

        tags = classify_pattern_tags(meta, evs, outcome, precursor_feats)
        data_quality = (
            "INSUFFICIENT_DATA" if is_legacy_only
            else ("RECONSTRUCTED_HISTORY" if has_any_candles else "ORIGINAL_SCAN")
        )
        # Unselected control samples: B-grade setups that were NOT elevated to S-focus
        is_control = bool((st.get("current_grade") == "B") and ("E_B_TO_S_UPGRADE" not in tags))

        case_row = {
            "case_id": case_id,
            "instrument_id": inst_id,
            "display_symbol": disp,
            "market": market,
            "setup_id": setup_id,
            "high_tf": high_tf,
            "low_tf": low_tf,
            "pattern_tags": tags,
            "taxonomy_version": tax_ver,
            "source_event_id": first_ev["event_id"],
            "first_detected_at": to_utc_iso(first_dt),
            "rule_version": rule_version,
            "data_quality": data_quality,
            "is_sample_data": False,
            "is_control_sample": is_control,
            "research_status": "TRACKING" if outcome["outcome_status"] == "PENDING" else "NEW",
            "outcome_status": outcome["outcome_status"],
        }

        # Deterministic zero-token RULE_ENGINE analysis + MUSE_ORIGINAL record if symbolMeta exists
        primary_snap_id = snapshots[0]["snapshot_id"] if snapshots else None
        analyses = [
            {
                "analysis_id": canonical_analysis_id(case_id, primary_snap_id, "RULE_ENGINE", "deterministic-v2.2", rule_version, "none"),
                "snapshot_id": primary_snap_id,
                "analyst": "RULE_ENGINE",
                "model_version": "deterministic-v2.2",
                "rule_version": rule_version,
                "key_levels": base_levels,
                "pattern_features": {"tags": tags, "lowPattern": (meta or {}).get("lowPattern")},
                "reasoning_summary": st.get("reason_summary") or first_ev.get("reason") or "規則引擎自動歸類",
                "confidence": 1.0 if not is_legacy_only else 0.3,
                "prompt_version": "none",
                "token_usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                "status": "OK",
            }
        ]
        if meta:
            analyses.append({
                "analysis_id": canonical_analysis_id(case_id, primary_snap_id, "MUSE_ORIGINAL", "rs-v4-scanner", rule_version, "none"),
                "snapshot_id": primary_snap_id,
                "analyst": "MUSE_ORIGINAL",
                "model_version": "rs-v4-scanner",
                "rule_version": rule_version,
                "key_levels": base_levels,
                "pattern_features": {
                    "grade": meta.get("grade"),
                    "previousGrade": meta.get("previousGrade"),
                    "lowFeatures": meta.get("lowFeatures") or [],
                    "confirmation": meta.get("confirmation") or [],
                    "waiting": meta.get("waiting") or [],
                },
                "reasoning_summary": f"原始掃描 {meta.get('grade')}級｜{meta.get('lowPattern') or ''}｜{'、'.join(meta.get('confirmation') or [])}".strip("｜"),
                "confidence": 0.85 if meta.get("grade") == "S" else 0.65,
                "prompt_version": "none",
                "token_usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                "status": "OK",
            })

        # Archive candles permanently for this case if present
        archived_candles = []
        for c in high_candles:
            archived_candles.append({
                **c,
                "timeframe": high_tf,
                "exchange_source": high_src_meta["exchange_source"],
                "data_source": "RECONSTRUCTED_HISTORY",
                "timezone": high_src_meta["timezone"],
                "price_adjustment": high_src_meta["price_adjustment"],
            })
        for c in low_candles:
            archived_candles.append({
                **c,
                "timeframe": low_tf,
                "exchange_source": low_src_meta["exchange_source"],
                "data_source": "RECONSTRUCTED_HISTORY",
                "timezone": low_src_meta["timezone"],
                "price_adjustment": low_src_meta["price_adjustment"],
            })

        created, sw = _upsert_case_bundle(db, case_row, snapshots, outcome, analyses, archived_candles)
        if created:
            cases_created += 1
        else:
            cases_updated += 1
        snapshots_written += sw

    return {
        "cases_created": cases_created,
        "cases_updated": cases_updated,
        "snapshots_written": snapshots_written,
        "live_fetches_used": live_fetches_used,
        "live_fetch_errors": live_fetch_errors,
    }


def _load_db_candles(db: ScannerDB, case_id: str, market: str, inst_id: str, timeframe: str) -> List[Dict[str, Any]]:
    rows = db.conn.execute(
        """
        SELECT open_time_ms AS time, close_time_ms AS closeTime, open, high, low, close, volume, quote_volume AS quoteVolume
        FROM pattern_case_candles
        WHERE case_id = ? AND timeframe = ?
        ORDER BY open_time_ms ASC
        """,
        (case_id, timeframe),
    ).fetchall()
    if rows:
        return [dict(r) for r in rows]
    rows2 = db.conn.execute(
        """
        SELECT open_time_ms AS time, close_time_ms AS closeTime, open, high, low, close, volume, quote_volume AS quoteVolume
        FROM candles
        WHERE market = ? AND instrument_id = ? AND timeframe = ? AND is_closed = 1
        ORDER BY open_time_ms ASC
        """,
        (market, inst_id, timeframe),
    ).fetchall()
    return [dict(r) for r in rows2]


def export_pattern_library_json(
    db: ScannerDB,
    out_dir: str | Path,
    page_size: int = 40,
) -> Dict[str, Any]:
    """Export public, de-identified paginated JSON + on-demand per-case snapshot JSONs.

    NEVER exports private user notes, personal feedback, or SQLite DB files!
    """
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    snap_dir = out / "pattern-library-snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    now_iso = to_utc_iso(datetime.now(TZ_UTC))
    taxonomy = load_taxonomy()

    cases_rows = db.conn.execute(
        """
        SELECT c.*, o.evaluation_rule_version, o.evaluation_start_time, o.evaluation_end_time,
               o.structure_confirmed, o.structure_invalidated, o.mfe, o.mae,
               o.time_to_confirmation, o.time_to_invalidation, o.outcome_metrics_json
        FROM pattern_cases c
        LEFT JOIN pattern_outcomes o ON c.case_id = o.case_id
        ORDER BY CASE
                   WHEN c.is_sample_data = 0 AND EXISTS (SELECT 1 FROM pattern_case_candles pc WHERE pc.case_id = c.case_id) THEN 0
                   WHEN c.is_sample_data = 1 THEN 1
                   ELSE 2
                 END ASC,
                 c.first_detected_at DESC
        """
    ).fetchall()

    exported_cases: List[Dict[str, Any]] = []
    outcome_counts: Dict[str, int] = {}
    market_counts: Dict[str, int] = {}
    tag_counts: Dict[str, int] = {}
    with_candles_count = 0
    sample_count = 0

    for r in cases_rows:
        cid = r["case_id"]
        tags = json.loads(r["pattern_tags_json"] or "[]")
        outcome_metrics = json.loads(r["outcome_metrics_json"] or "{}")

        snaps = [
            dict(s)
            for s in db.conn.execute(
                "SELECT * FROM pattern_snapshots WHERE case_id = ? ORDER BY as_of_time ASC",
                (cid,),
            ).fetchall()
        ]
        for s in snaps:
            s["high_tf_candle_ref"] = json.loads(s["high_tf_candle_ref"]) if s.get("high_tf_candle_ref") else None
            s["low_tf_candle_ref"] = json.loads(s["low_tf_candle_ref"]) if s.get("low_tf_candle_ref") else None
            s["key_levels"] = json.loads(s.pop("key_levels_json") or "{}")
            s["features"] = json.loads(s.pop("features_json") or "{}")

        # Public analyses only (exclude USER_MANUAL private notes from public GitHub JSON!)
        analyses = [
            dict(a)
            for a in db.conn.execute(
                """
                SELECT * FROM pattern_analyses
                WHERE case_id = ? AND analyst != 'USER_MANUAL'
                ORDER BY created_at ASC
                """,
                (cid,),
            ).fetchall()
        ]
        for a in analyses:
            a["key_levels"] = json.loads(a.pop("key_levels_json") or "{}")
            a["pattern_features"] = json.loads(a.pop("pattern_features_json") or "{}")
            a["token_usage"] = json.loads(a["token_usage"] or "{}")

        # Load permanent archived candles for this case
        h_candles = [
            dict(x)
            for x in db.conn.execute(
                """
                SELECT open_time_ms AS time, close_time_ms AS closeTime, open, high, low, close, volume, quote_volume AS quoteVolume, exchange_source, timezone, price_adjustment
                FROM pattern_case_candles
                WHERE case_id = ? AND timeframe = ?
                ORDER BY open_time_ms ASC
                """,
                (cid, r["high_tf"]),
            ).fetchall()
        ]
        l_candles = [
            dict(x)
            for x in db.conn.execute(
                """
                SELECT open_time_ms AS time, close_time_ms AS closeTime, open, high, low, close, volume, quote_volume AS quoteVolume, exchange_source, timezone, price_adjustment
                FROM pattern_case_candles
                WHERE case_id = ? AND timeframe = ?
                ORDER BY open_time_ms ASC
                """,
                (cid, r["low_tf"]),
            ).fetchall()
        ]

        # Precursor thumbnail slice (STRICTLY Stage 1 or Stage 2 BEFORE extension, never Stage 4 outcome!)
        precursor_snap = next((s for s in snaps if s["stage"] == "STAGE_1_EMERGING"), None) \
            or next((s for s in snaps if s["stage"] == "STAGE_2_BREAKOUT"), None) \
            or (snaps[0] if snaps else None)

        thumb_candles: List[Dict[str, Any]] = []
        has_replay_candles = bool(h_candles or l_candles)
        if has_replay_candles:
            with_candles_count += 1
            if precursor_snap:
                as_of_dt = parse_iso_dt(precursor_snap["as_of_time"])
                if as_of_dt:
                    as_of_ms = int(as_of_dt.timestamp() * 1000)
                    sliced_h = slice_candles_as_of(h_candles, as_of_ms, r["market"], r["high_tf"])
                    # Keep last 90 bars (including 60-bar MA warmup!) for accurate precursor thumbnail
                    thumb_candles = [
                        {
                            "time": c["time"], "closeTime": c["closeTime"],
                            "open": c["open"], "high": c["high"], "low": c["low"], "close": c["close"],
                            "volume": c["volume"], "quoteVolume": c["quoteVolume"],
                        }
                        for c in sliced_h[-90:]
                    ]
            # Write on-demand full replay bundle to pattern-library-snapshots/<case_id>.json
            detail_payload = {
                "schemaVersion": "2.2.0",
                "case_id": cid,
                "instrument_id": r["instrument_id"],
                "display_symbol": r["display_symbol"],
                "market": r["market"],
                "high_tf": r["high_tf"],
                "low_tf": r["low_tf"],
                "is_sample_data": bool(r["is_sample_data"]),
                "exchange_source_high": h_candles[0]["exchange_source"] if h_candles else None,
                "exchange_source_low": l_candles[0]["exchange_source"] if l_candles else None,
                "timezone": h_candles[0]["timezone"] if h_candles else ("UTC" if r["market"] == "CRYPTO" else ("Asia/Taipei" if r["market"] == "TW" else "America/New_York")),
                "price_adjustment": h_candles[0]["price_adjustment"] if h_candles else "UNADJUSTED",
                "snapshots": snaps,
                "analyses": analyses,
                "highCandles": [
                    {"time": c["time"], "closeTime": c["closeTime"], "open": c["open"], "high": c["high"], "low": c["low"], "close": c["close"], "volume": c["volume"], "quoteVolume": c["quoteVolume"]}
                    for c in h_candles
                ],
                "lowCandles": [
                    {"time": c["time"], "closeTime": c["closeTime"], "open": c["open"], "high": c["high"], "low": c["low"], "close": c["close"], "volume": c["volume"], "quoteVolume": c["quoteVolume"]}
                    for c in l_candles
                ],
            }
            (snap_dir / f"{cid}.json").write_text(
                json.dumps(detail_payload, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )

        if r["is_sample_data"]:
            sample_count += 1
        outcome_counts[r["outcome_status"]] = outcome_counts.get(r["outcome_status"], 0) + 1
        market_counts[r["market"]] = market_counts.get(r["market"], 0) + 1
        for t in tags:
            tag_counts[t] = tag_counts.get(t, 0) + 1

        b_to_s = bool("E_B_TO_S_UPGRADE" in tags or outcome_metrics.get("bToSUpgraded"))
        orig_grade = (precursor_snap or {}).get("original_grade")
        latest_grade = snaps[-1].get("original_grade") if snaps else orig_grade

        exported_cases.append({
            "case_id": cid,
            "instrument_id": r["instrument_id"],
            "display_symbol": r["display_symbol"],
            "market": r["market"],
            "setup_id": r["setup_id"],
            "high_tf": r["high_tf"],
            "low_tf": r["low_tf"],
            "pattern_tags": tags,
            "taxonomy_version": r["taxonomy_version"],
            "source_event_id": r["source_event_id"],
            "first_detected_at": r["first_detected_at"],
            "rule_version": r["rule_version"],
            "data_quality": r["data_quality"],
            "is_sample_data": bool(r["is_sample_data"]),
            "is_control_sample": bool(r["is_control_sample"]),
            "research_status": r["research_status"],
            "outcome_status": r["outcome_status"],
            "b_to_s_upgraded": b_to_s,
            "original_grade": orig_grade,
            "latest_grade": latest_grade,
            "has_replay_candles": has_replay_candles,
            "snapshot_file": f"pattern-library-snapshots/{cid}.json" if has_replay_candles else None,
            "precursor_as_of_time": precursor_snap["as_of_time"] if precursor_snap else r["first_detected_at"],
            "precursor_stage": precursor_snap["stage"] if precursor_snap else None,
            "precursor_key_levels": (precursor_snap or {}).get("key_levels") or {},
            "precursor_thumb_candles": thumb_candles,
            "snapshots_meta": [
                {
                    "snapshot_id": s["snapshot_id"],
                    "stage": s["stage"],
                    "as_of_time": s["as_of_time"],
                    "original_grade": s["original_grade"],
                    "previous_grade": s["previous_grade"],
                    "data_source": s["data_source"],
                    "snapshot_type": s["snapshot_type"],
                    "key_levels": s["key_levels"],
                }
                for s in snaps
            ],
            "outcome": {
                "evaluation_rule_version": r["evaluation_rule_version"],
                "evaluation_start_time": r["evaluation_start_time"],
                "evaluation_end_time": r["evaluation_end_time"],
                "outcome_status": r["outcome_status"],
                "structure_confirmed": bool(r["structure_confirmed"]),
                "structure_invalidated": bool(r["structure_invalidated"]),
                "mfe": r["mfe"],
                "mae": r["mae"],
                "time_to_confirmation": r["time_to_confirmation"],
                "time_to_invalidation": r["time_to_invalidation"],
                "metrics": outcome_metrics,
            },
            "analyses_summary": [
                {
                    "analysis_id": a["analysis_id"],
                    "analyst": a["analyst"],
                    "model_version": a["model_version"],
                    "key_levels": a["key_levels"],
                    "reasoning_summary": a["reasoning_summary"],
                    "confidence": a["confidence"],
                    "status": a["status"],
                }
                for a in analyses
            ],
        })

    # Write paginated case files (pattern-library-cases-p1.json, p2.json, ...)
    page_files: List[str] = []
    total_pages = max(1, (len(exported_cases) + page_size - 1) // page_size)
    for page_idx in range(total_pages):
        chunk = exported_cases[page_idx * page_size : (page_idx + 1) * page_size]
        fname = f"pattern-library-cases-p{page_idx + 1}.json"
        (out / fname).write_text(
            json.dumps({
                "schemaVersion": "2.2.0",
                "generatedAt": now_iso,
                "page": page_idx + 1,
                "totalPages": total_pages,
                "cases": chunk,
            }, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        page_files.append(fname)

    # Write lightweight public index
    index_payload = {
        "schemaVersion": "2.2.0",
        "taxonomyVersion": taxonomy["taxonomyVersion"],
        "evaluationRuleVersion": taxonomy["evaluationRuleVersion"],
        "generatedAt": now_iso,
        "privacyGuarantee": "Public de-identified market cases only. Private bookmarks, user feedback, and manual notes stay in Firebase rs-sync-v2.",
        "counts": {
            "totalCases": len(exported_cases),
            "withReplayCandles": with_candles_count,
            "sampleTestCases": sample_count,
            "byOutcome": outcome_counts,
            "byMarket": market_counts,
            "byTag": tag_counts,
        },
        "astraQuotaConfig": taxonomy["astraQuota"],
        "taxonomy": taxonomy["categories"],
        "outcomeDefinitions": taxonomy["outcomeDefinitions"],
        "pages": page_files,
    }
    (out / "pattern-library-index.json").write_text(
        json.dumps(index_payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return index_payload


def main() -> int:
    parser = argparse.ArgumentParser(description="Build RS Scanner V2.2 Precursor Pattern Library from SQLite")
    parser.add_argument("--db", required=True, help="SQLite database path")
    parser.add_argument("--out-dir", required=True, help="Output directory for pattern-library-*.json")
    parser.add_argument("--fetch-live", action="store_true", help="Optionally fetch strict exchange OHLCV for replay")
    parser.add_argument("--max-live-fetch", type=int, default=12)
    args = parser.parse_args()

    with ScannerDB(args.db) as db:
        build_res = build_cases_from_db(db, fetch_live=args.fetch_live, max_live_fetch=args.max_live_fetch)
        idx = export_pattern_library_json(db, args.out_dir)
    print(json.dumps({"build": build_res, "counts": idx["counts"], "pages": idx["pages"]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
