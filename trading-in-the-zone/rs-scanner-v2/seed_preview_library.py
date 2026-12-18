#!/usr/bin/env python3
"""Seed RS Scanner V2.2 Preview Pattern Library from real observation.json + clearly labeled sample replay cases.

Strict Section 20 policy:
- Builds real cases first from actual SQLite history imported from observation.json.
- Attempts strict live OHLCV fetch for real cases if network allows (never mixing Futures/Spot).
- For preview replay demonstration where SQLite lacks full multi-stage candles, adds clearly
  labeled synthetic showcase cases (`is_sample_data=True`, `data_source='SAMPLE_TEST_DATA'`,
  instrument prefix `SAMPLE:`) so test data NEVER masquerades as real market data!
"""

from __future__ import annotations

import argparse
import json
import math
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Tuple

from db import ScannerDB
from import_observation import import_observation_file
from market_calendar import TZ_UTC, ms_to_utc_iso, to_utc_iso
from pattern_library import (
    _upsert_case_bundle,
    build_cases_from_db,
    canonical_analysis_id,
    canonical_case_id,
    canonical_snapshot_id,
    compute_as_of_features,
    export_pattern_library_json,
    slice_candles_as_of,
    stable_json_hash,
)


def _gen_dual_tf_scenario(
    scenario: str,
    market: str,
    start_utc: datetime,
    base_price: float,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Dict[str, Any]]:
    """Generate deterministic high-TF (110 bars) and aligned low-TF (220 bars) OHLCV series.

    Bar indices on high_tf:
      0..64  : MA60 warmup + range consolidation
      65..74 : Stage 1 Emerging (tight MA30/45/60 convergence near upper consolidation)
      75     : Stage 2 Breakout (breaks prior 20-bar high with strong volume)
      76..84 : Stage 3 Pullback / Retest / Confirmation (or failure in false_breakout)
      85..109: Stage 4 Outcome (continuation / breakdown / sideways unconfirmed / pending ends at 78)
    """
    high_step_min = 240 if market == "CRYPTO" else 1440
    low_step_min = 30 if market == "CRYPTO" else 60
    sub_ratio = 8 if market == "CRYPTO" else 5  # 8x 30M per 4H; 5x 1H per 1D
    total_high = 80 if scenario == "pending" else 108

    high_candles: List[Dict[str, Any]] = []
    low_candles: List[Dict[str, Any]] = []

    price = base_price
    consolidation_high = round(base_price * 1.06, 4)
    base_low = round(base_price * 0.96, 4)

    for i in range(total_high):
        o_dt = start_utc + timedelta(minutes=i * high_step_min)
        c_dt = o_dt + timedelta(minutes=high_step_min)
        o = price
        vol = 1200.0

        if i < 65:
            # Gentle base building & MA convergence around base_price..1.035*base_price
            target = base_price * (0.99 + 0.04 * (i / 65.0) + 0.012 * math.sin(i * 0.45))
            c = target
            h = max(o, c) * 1.008
            l = min(o, c) * 0.992
            vol = 1000.0 + (i % 5) * 120.0
        elif i < 75:
            # Stage 1: Tight consolidation right below consolidation_high (MA30>45>60 converging)
            frac = (i - 65) / 10.0
            c = base_price * (1.032 + 0.022 * frac + 0.004 * math.sin(i * 1.2))
            h = min(consolidation_high * 0.998, max(o, c) * 1.005)
            l = min(o, c) * 0.995
            vol = 850.0
        elif i == 75:
            # Stage 2: Clean Breakout above consolidation_high with 3.8x volume!
            o = consolidation_high * 0.992
            c = consolidation_high * 1.045
            h = c * 1.009
            l = consolidation_high * 0.988
            vol = 4600.0
        elif i <= 82:
            # Stage 3 window
            if scenario == "false_breakout":
                # Rapid bull trap: bar 76 stalls, bar 77-79 collapses back below consolidation_high & base_low
                if i == 76:
                    c = o * 1.005
                    h = c * 1.015
                    l = o * 0.99
                    vol = 2100.0
                else:
                    c = o * 0.968
                    h = o * 1.004
                    l = c * 0.992
                    vol = 3800.0
            elif scenario == "unconfirmed_b":
                # Drifts sideways above MA60 without crisp confirmation bounce
                c = consolidation_high * (1.028 + 0.008 * math.sin(i))
                h = max(o, c) * 1.006
                l = min(o, c) * 0.993
                vol = 900.0
            elif scenario == "pending":
                # Just broke out, starting healthy low-vol pullback
                c = o * 0.996
                h = o * 1.004
                l = c * 0.995
                vol = 950.0
            else:
                # Healthy low-vol pullback to consolidation_high (bars 76-79), then pin-bar & resumption (80-82)
                if i <= 79:
                    c = consolidation_high * (1.032 - 0.007 * (i - 75))
                    h = max(o, c) * 1.005
                    l = consolidation_high * 0.997
                    vol = 780.0
                elif i == 80:
                    # Textbook bullish pin bar retesting breakout zone!
                    o = consolidation_high * 1.012
                    c = consolidation_high * 1.020
                    l = consolidation_high * 0.988
                    h = c * 1.004
                    vol = 2600.0
                else:
                    c = o * 1.018
                    h = c * 1.007
                    l = o * 0.997
                    vol = 2800.0
        else:
            # Stage 4 outcome evolution (bars 83..107)
            if scenario in ("continued_b2s", "continued_us"):
                c = o * (1.008 + 0.004 * math.sin(i * 0.7))
                h = max(o, c) * 1.009
                l = min(o, c) * 0.994
                vol = 2200.0 + (i % 4) * 300.0
            elif scenario == "confirmed_tw":
                c = o * (1.004 + 0.003 * math.sin(i * 0.8))
                h = max(o, c) * 1.007
                l = min(o, c) * 0.995
                vol = 1800.0
            elif scenario == "false_breakout":
                c = o * (0.994 + 0.005 * math.sin(i))
                h = max(o, c) * 1.007
                l = min(o, c) * 0.990
                vol = 1600.0
            elif scenario == "breakdown":
                # Holds briefly then cracks hard below MA60 & base_low around bar 88
                if i < 87:
                    c = o * 0.996
                    h = o * 1.004
                    l = c * 0.994
                    vol = 1100.0
                else:
                    c = o * 0.982
                    h = o * 1.003
                    l = c * 0.991
                    vol = 3100.0
            else:  # unconfirmed_b
                c = consolidation_high * (1.015 + 0.01 * math.sin(i * 0.5))
                h = max(o, c) * 1.006
                l = min(o, c) * 0.993
                vol = 880.0

        hc = {
            "time": int(o_dt.timestamp() * 1000),
            "closeTime": int(c_dt.timestamp() * 1000),
            "open": round(o, 4),
            "high": round(h, 4),
            "low": round(l, 4),
            "close": round(c, 4),
            "volume": round(vol, 2),
            "quoteVolume": round(c * vol, 2),
        }
        high_candles.append(hc)

        # Subdivide into aligned low-TF candles strictly within [o_dt, c_dt]
        sub_o = o
        for s in range(sub_ratio):
            so_dt = o_dt + timedelta(minutes=s * low_step_min)
            sc_dt = so_dt + timedelta(minutes=low_step_min)
            frac_next = (s + 1) / float(sub_ratio)
            sub_c = c if s == sub_ratio - 1 else round(o + (c - o) * frac_next + (c * 0.0025 * math.sin((i * sub_ratio + s) * 1.3)), 4)
            sub_h = round(max(sub_o, sub_c) * 1.0035, 4)
            sub_l = round(min(sub_o, sub_c) * 0.9965, 4)
            # Pin bar detail on Stage 3 confirmation sub-candle
            if scenario in ("continued_b2s", "confirmed_tw", "continued_us") and i == 80 and s == sub_ratio - 2:
                sub_l = round(min(sub_l, l), 4)
            sub_vol = round(vol / sub_ratio * (1.5 if s == sub_ratio - 1 else 0.9), 2)
            low_candles.append({
                "time": int(so_dt.timestamp() * 1000),
                "closeTime": int(sc_dt.timestamp() * 1000),
                "open": round(sub_o, 4),
                "high": min(h, sub_h) if s != sub_ratio - 1 else max(sub_h, sub_c),
                "low": max(l, sub_l) if not (i == 80 and s == sub_ratio - 2) else sub_l,
                "close": round(sub_c, 4),
                "volume": sub_vol,
                "quoteVolume": round(sub_c * sub_vol, 2),
            })
            sub_o = sub_c
        price = c

    info = {
        "consolidation_high": consolidation_high,
        "breakout_level": consolidation_high,
        "retest_support": round(consolidation_high * 0.995, 4),
        "invalidation_level": base_low,
        "s1_idx": 73,
        "s2_idx": 75,
        "s3_idx": 80 if total_high > 80 else None,
        "s4_idx": (total_high - 1) if total_high > 85 else None,
    }
    return high_candles, low_candles, info


def seed_labeled_showcase_cases(db: ScannerDB) -> int:
    """Insert 7 explicitly labeled SAMPLE_TEST_DATA showcase cases covering all outcomes & markets."""
    specs = [
        {
            "scenario": "continued_b2s",
            "market": "CRYPTO",
            "instrument_id": "SAMPLE:SYN_SOLUSDT.P",
            "display_symbol": "SYN_SOLUSDT.P",
            "setup_id": "stp_sample_sol_001",
            "base_price": 180.0,
            "start_utc": datetime(2026, 11, 28, 0, 0, tzinfo=TZ_UTC),
            "outcome_status": "CONTINUED",
            "tags": ["A_PRE_BREAKOUT_CONSOLIDATION", "B_MA_CONVERGENCE_TO_EXPANSION", "C_FIRST_PULLBACK_AFTER_BREAKOUT", "E_B_TO_S_UPGRADE", "F_LOW_VOL_PULLBACK_RESUMPTION", "G_PULLBACK_PIN_BAR", "H_SUDDEN_VOL_TREND_STRUCTURE"],
            "s1_grade": "B", "s2_grade": "B", "s3_grade": "S", "s3_prev": "B",
            "mfe": 21.4, "mae": -1.3, "ttc": 1200, "tti": None,
            "muse_note": "4H 盤整上緣 190.8 蓄勢、MA30/45/60 緊密收斂後帶 3.8x 突兀量突破；30M 縮量回踩收針完成 B→S 升級，結構延續無觸及破壞點。",
            "muse_indep_delta": 1.004,
            "astra_delta": 0.996,
            "astra_note": "關鍵差異：Astra 將突破確認位上調至實體收盤中緣，並認為回踩支撐與 MA30 重疊度高，結構品質屬高確定性。",
        },
        {
            "scenario": "confirmed_tw",
            "market": "TW",
            "instrument_id": "SAMPLE:SYN_2330",
            "display_symbol": "SYN_2330",
            "setup_id": "stp_sample_tw2330_001",
            "base_price": 1020.0,
            "start_utc": datetime(2026, 8, 10, 1, 0, tzinfo=TZ_UTC),
            "outcome_status": "CONFIRMED",
            "tags": ["A_PRE_BREAKOUT_CONSOLIDATION", "C_FIRST_PULLBACK_AFTER_BREAKOUT", "F_LOW_VOL_PULLBACK_RESUMPTION", "G_PULLBACK_PIN_BAR"],
            "s1_grade": "B", "s2_grade": "B", "s3_grade": "S", "s3_prev": "B",
            "mfe": 9.8, "mae": -1.8, "ttc": 7200, "tti": None,
            "muse_note": "台股日K（1D）盤整突破前高後，1H 低週期縮量回踩收針守穩突破區，完成結構確認。",
            "muse_indep_delta": 1.002,
            "astra_delta": 0.997,
            "astra_note": "台股跳空缺口上緣亦形成次級支撐；兩組關鍵價位差約 0.5%，均未跌破結構底。",
        },
        {
            "scenario": "continued_us",
            "market": "US",
            "instrument_id": "SAMPLE:SYN_NVDA",
            "display_symbol": "SYN_NVDA",
            "setup_id": "stp_sample_usnvda_001",
            "base_price": 135.0,
            "start_utc": datetime(2026, 8, 12, 13, 30, tzinfo=TZ_UTC),
            "outcome_status": "CONTINUED",
            "tags": ["B_MA_CONVERGENCE_TO_EXPANSION", "D_ORDERLY_MA_UPTREND", "H_SUDDEN_VOL_TREND_STRUCTURE"],
            "s1_grade": "B", "s2_grade": "A", "s3_grade": "S", "s3_prev": "A",
            "mfe": 18.6, "mae": -1.1, "ttc": 5760, "tti": None,
            "muse_note": "美股 1D 均線糾結轉多頭發散，1H 維持等距緩步墊高，量能呈現上漲放量、整理縮量。",
            "muse_indep_delta": 1.003,
            "astra_delta": 0.995,
            "astra_note": "美股開盤首小時波動較大，建議以 1H 收盤價確認突破，避免盤中假穿。",
        },
        {
            "scenario": "false_breakout",
            "market": "CRYPTO",
            "instrument_id": "SAMPLE:SYN_FAKEUSDT.P",
            "display_symbol": "SYN_FAKEUSDT.P",
            "setup_id": "stp_sample_fake_001",
            "base_price": 2.40,
            "start_utc": datetime(2026, 11, 29, 0, 0, tzinfo=TZ_UTC),
            "outcome_status": "INVALIDATED",
            "tags": ["E_B_TO_S_UPGRADE", "H_SUDDEN_VOL_TREND_STRUCTURE", "I_FALSE_BREAKOUT"],
            "s1_grade": "B", "s2_grade": "S", "s3_grade": "B", "s3_prev": "S",
            "mfe": 4.9, "mae": -14.2, "ttc": None, "tti": 720,
            "muse_note": "【反例】盤中一度觸發 B→S 升級，但突破後 3 根 4H 內即放量跌回突破區與起漲低點，屬典型假突破（證明 B→S 不等同於成功）。",
            "muse_indep_delta": 0.992,
            "astra_delta": 1.008,
            "astra_note": "對照成功案例可見：突破前 30M 斜率過陡且回檔量高於上漲量，屬於追高假突破風險型態。",
        },
        {
            "scenario": "breakdown",
            "market": "CRYPTO",
            "instrument_id": "SAMPLE:SYN_BRKUSDT.P",
            "display_symbol": "SYN_BRKUSDT.P",
            "setup_id": "stp_sample_brk_001",
            "base_price": 0.85,
            "start_utc": datetime(2026, 11, 26, 0, 0, tzinfo=TZ_UTC),
            "outcome_status": "INVALIDATED",
            "tags": ["C_FIRST_PULLBACK_AFTER_BREAKOUT", "J_STRUCTURE_BREAKDOWN"],
            "s1_grade": "B", "s2_grade": "B", "s3_grade": "B", "s3_prev": "B",
            "mfe": 6.2, "mae": -11.5, "ttc": 1200, "tti": 3120,
            "muse_note": "【結構破壞反例】初次突破後雖嘗試回踩，但後續反彈無量，連續 2 根 4H 收破 MA60 並跌破突破低點，結構正式失效。",
            "muse_indep_delta": 0.996,
            "astra_delta": 1.005,
            "astra_note": "與假突破不同，此案在二次測試時動能背離、回彈量衰減，於第 12 根 4H 後結構破壞。",
        },
        {
            "scenario": "unconfirmed_b",
            "market": "CRYPTO",
            "instrument_id": "SAMPLE:SYN_WAITUSDT.P",
            "display_symbol": "SYN_WAITUSDT.P",
            "setup_id": "stp_sample_wait_001",
            "base_price": 12.5,
            "start_utc": datetime(2026, 11, 27, 0, 0, tzinfo=TZ_UTC),
            "outcome_status": "NOT_CONFIRMED",
            "tags": ["D_ORDERLY_MA_UPTREND", "K_B_GRADE_UNCONFIRMED"],
            "s1_grade": "B", "s2_grade": "B", "s3_grade": "B", "s3_prev": "B",
            "mfe": 3.4, "mae": -2.1, "ttc": None, "tti": None,
            "muse_note": "【未能確認對照組】觀察窗口內維持 B 級橫盤整理、未完成低週期回踩轉強，但亦未跌破 MA60；與結構破壞分開歸類。",
            "muse_indep_delta": 1.000,
            "astra_delta": 1.002,
            "astra_note": "缺乏量能催化導致觀察期屆滿仍未升級，適合作為「等待條件未滿足」的對照樣本。",
        },
        {
            "scenario": "pending",
            "market": "CRYPTO",
            "instrument_id": "SAMPLE:SYN_PENDUSDT.P",
            "display_symbol": "SYN_PENDUSDT.P",
            "setup_id": "stp_sample_pend_001",
            "base_price": 4.20,
            "start_utc": datetime(2026, 12, 5, 0, 0, tzinfo=TZ_UTC),
            "outcome_status": "PENDING",
            "tags": ["A_PRE_BREAKOUT_CONSOLIDATION", "B_MA_CONVERGENCE_TO_EXPANSION"],
            "s1_grade": "B", "s2_grade": "B", "s3_grade": None, "s3_prev": None,
            "mfe": 4.1, "mae": -0.6, "ttc": None, "tti": None,
            "muse_note": "【追蹤中前置樣貌】剛突破 4H 盤整區上緣，目前處於低量初次回檔階段，尚未完成 30M 確認（Stage 3/4 資料待後續市場發展）。",
            "muse_indep_delta": 1.001,
            "astra_delta": 0.998,
            "astra_note": "尚在追蹤觀察窗內，嚴格保持 PENDING，不預判成敗。",
        },
    ]

    for sp in specs:
        mkt = sp["market"]
        high_tf = "4H" if mkt == "CRYPTO" else "1D"
        low_tf = "30M" if mkt == "CRYPTO" else "1H"
        tz = "UTC" if mkt == "CRYPTO" else ("Asia/Taipei" if mkt == "TW" else "America/New_York")
        h_candles, l_candles, info = _gen_dual_tf_scenario(sp["scenario"], mkt, sp["start_utc"], sp["base_price"])
        cid = canonical_case_id(mkt, sp["instrument_id"], sp["setup_id"])

        key_levels = {
            "consolidation_high": info["consolidation_high"],
            "breakout_level": info["breakout_level"],
            "retest_support": info["retest_support"],
            "invalidation_level": info["invalidation_level"],
        }

        stage_defs = [
            ("STAGE_1_EMERGING", "PRECURSOR", info["s1_idx"], sp["s1_grade"], None),
            ("STAGE_2_BREAKOUT", "PRECURSOR", info["s2_idx"], sp["s2_grade"], sp["s1_grade"]),
            ("STAGE_3_CONFIRMATION", "MILESTONE", info["s3_idx"], sp["s3_grade"], sp["s3_prev"]),
            ("STAGE_4_OUTCOME", "OUTCOME", info["s4_idx"], sp["s3_grade"], sp["s3_prev"]),
        ]

        snapshots = []
        for stage_name, snap_type, idx, grade, prev_grade in stage_defs:
            if idx is None:
                continue
            as_of_ms = int(h_candles[idx]["closeTime"])
            as_of_iso = ms_to_utc_iso(as_of_ms)
            hs = slice_candles_as_of(h_candles, as_of_ms, mkt, high_tf)
            ls = slice_candles_as_of(l_candles, as_of_ms, mkt, low_tf)
            hf = compute_as_of_features(hs)
            lf = compute_as_of_features(ls)
            kl = dict(key_levels)
            if stage_name == "STAGE_3_CONFIRMATION" and ls:
                kl["ltf_confirm_price"] = ls[-1]["close"]
            snap_id = canonical_snapshot_id(cid, stage_name, as_of_iso, snap_type)
            h_ref = {"exchange_source": "SAMPLE_SYNTHETIC", "instrument_id": sp["instrument_id"], "timeframe": high_tf, "bar_count": len(hs), "last_close_ms": as_of_ms, "timezone": tz, "price_adjustment": "SAMPLE_SYNTHETIC"}
            l_ref = {"exchange_source": "SAMPLE_SYNTHETIC", "instrument_id": sp["instrument_id"], "timeframe": low_tf, "bar_count": len(ls), "last_close_ms": int(ls[-1]["closeTime"]) if ls else None, "timezone": tz, "price_adjustment": "SAMPLE_SYNTHETIC"}
            snapshots.append({
                "snapshot_id": snap_id,
                "stage": stage_name,
                "as_of_time": as_of_iso,
                "high_tf_candle_ref": h_ref,
                "low_tf_candle_ref": l_ref,
                "original_grade": grade,
                "previous_grade": prev_grade,
                "key_levels": kl,
                "features": {"highTf": hf, "lowTf": lf},
                "data_source": "SAMPLE_TEST_DATA",
                "snapshot_type": snap_type,
                "snapshot_hash": stable_json_hash({"as_of": as_of_iso, "kl": kl}),
            })

        first_iso = ms_to_utc_iso(int(h_candles[info["s1_idx"]]["closeTime"]))
        end_iso = ms_to_utc_iso(int(h_candles[info["s4_idx"]]["closeTime"])) if info["s4_idx"] is not None else None
        case_row = {
            "case_id": cid,
            "instrument_id": sp["instrument_id"],
            "display_symbol": sp["display_symbol"],
            "market": mkt,
            "setup_id": sp["setup_id"],
            "high_tf": high_tf,
            "low_tf": low_tf,
            "pattern_tags": sp["tags"],
            "taxonomy_version": "2.2.0",
            "source_event_id": f"evt_sample_{sp['scenario']}",
            "first_detected_at": first_iso,
            "rule_version": "rs_v2.0.0",
            "data_quality": "SAMPLE_TEST_DATA",
            "is_sample_data": True,
            "is_control_sample": sp["scenario"] == "unconfirmed_b",
            "research_status": "TRACKING" if sp["outcome_status"] == "PENDING" else "REVIEWED",
            "outcome_status": sp["outcome_status"],
        }
        outcome_row = {
            "evaluation_rule_version": "outcome_v2.2.0",
            "evaluation_start_time": ms_to_utc_iso(int(h_candles[info["s2_idx"]]["closeTime"])),
            "evaluation_end_time": end_iso,
            "outcome_status": sp["outcome_status"],
            "structure_confirmed": 1 if sp["outcome_status"] in ("CONFIRMED", "CONTINUED") else 0,
            "structure_invalidated": 1 if sp["outcome_status"] == "INVALIDATED" else 0,
            "mfe": sp["mfe"],
            "mae": sp["mae"],
            "time_to_confirmation": sp["ttc"],
            "time_to_invalidation": sp["tti"],
            "outcome_metrics": {
                "bToSUpgraded": "E_B_TO_S_UPGRADE" in sp["tags"],
                "falseBreakout": sp["scenario"] == "false_breakout",
                "sampleDataDisclaimer": "明確標示之合成測試樣本，僅供 Preview 互動回放與盲測驗證，絕不冒充真實市場行情。",
            },
        }
        p_snap = snapshots[1]["snapshot_id"] if len(snapshots) > 1 else snapshots[0]["snapshot_id"]
        muse_indep_levels = {k: round(v * sp["muse_indep_delta"], 4) for k, v in key_levels.items()}
        astra_levels = {k: round(v * sp["astra_delta"], 4) for k, v in key_levels.items()}
        analyses = [
            {
                "analysis_id": canonical_analysis_id(cid, p_snap, "MUSE_ORIGINAL", "rs-v4-scanner", "rs_v2.0.0", "none"),
                "snapshot_id": p_snap,
                "analyst": "MUSE_ORIGINAL",
                "model_version": "rs-v4-scanner",
                "rule_version": "rs_v2.0.0",
                "key_levels": key_levels,
                "pattern_features": {"tags": sp["tags"]},
                "reasoning_summary": sp["muse_note"],
                "confidence": 0.82,
                "prompt_version": "none",
                "token_usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                "status": "OK",
            },
            {
                "analysis_id": canonical_analysis_id(cid, p_snap, "MUSE_INDEPENDENT", "muse-review-v2.2", "rs_v2.0.0", "p_muse_v1"),
                "snapshot_id": p_snap,
                "analyst": "MUSE_INDEPENDENT",
                "model_version": "muse-review-v2.2",
                "rule_version": "rs_v2.0.0",
                "key_levels": muse_indep_levels,
                "pattern_features": {"independentReassessment": True},
                "reasoning_summary": f"Muse 獨立覆盤：重新校準盤整上緣至 {muse_indep_levels['consolidation_high']}，觀察量縮回測品質與均線斜率。",
                "confidence": 0.78,
                "prompt_version": "p_muse_v1",
                "token_usage": {"input_tokens": 420, "output_tokens": 160, "total_tokens": 580},
                "status": "OK",
            },
            {
                "analysis_id": canonical_analysis_id(cid, p_snap, "ASTRA", "astra-deep-v1", "rs_v2.0.0", "p_astra_v1"),
                "snapshot_id": p_snap,
                "analyst": "ASTRA",
                "model_version": "astra-deep-v1",
                "rule_version": "rs_v2.0.0",
                "key_levels": astra_levels,
                "pattern_features": {"deepResearch": True},
                "reasoning_summary": sp["astra_note"],
                "confidence": 0.80,
                "prompt_version": "p_astra_v1",
                "token_usage": {"input_tokens": 890, "output_tokens": 310, "total_tokens": 1200},
                "status": "OK",
            },
        ]

        archived = [
            {**c, "timeframe": high_tf, "exchange_source": "SAMPLE_SYNTHETIC", "data_source": "SAMPLE_TEST_DATA", "timezone": tz, "price_adjustment": "SAMPLE_SYNTHETIC"}
            for c in h_candles
        ] + [
            {**c, "timeframe": low_tf, "exchange_source": "SAMPLE_SYNTHETIC", "data_source": "SAMPLE_TEST_DATA", "timezone": tz, "price_adjustment": "SAMPLE_SYNTHETIC"}
            for c in l_candles
        ]
        _upsert_case_bundle(db, case_row, snapshots, outcome_row, analyses, archived)
    return len(specs)


def main() -> int:
    parser = argparse.ArgumentParser(description="Seed V2.2 Preview Pattern Library from real observation.json + labeled test showcase")
    parser.add_argument("--observation", required=True)
    parser.add_argument("--db", required=True)
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--try-live-fetch", action="store_true")
    parser.add_argument("--include-labeled-samples", action="store_true")
    args = parser.parse_args()

    obs_summary = import_observation_file(args.observation, args.db)
    with ScannerDB(args.db) as db:
        build_res = build_cases_from_db(db, fetch_live=args.try_live_fetch, max_live_fetch=8)
        samples_added = seed_labeled_showcase_cases(db) if args.include_labeled_samples else 0
        idx = export_pattern_library_json(db, args.out_dir, page_size=40)

    print(json.dumps({
        "observationImport": obs_summary,
        "realCasesBuild": build_res,
        "labeledSamplesAdded": samples_added,
        "exportedCounts": idx["counts"],
        "exportedPages": idx["pages"],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
