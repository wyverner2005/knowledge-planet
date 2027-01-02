#!/usr/bin/env python3
"""Historical data importer: rebuild verifiable v2 events from existing observation.json.

Strict data integrity rules (Section 11):
- Reconstructs confirmed events using date groups, scanTime, previousGrade, grade,
  breakoutTime, confirmation, waiting, and lowPattern.
- Legacy records WITHOUT symbolMeta are marked strictly as LEGACY_NO_META_APPEARANCE
  (never fabricates grades, patterns, or historical S signals).
- Explicitly distinguishes:
  - KNOWN_META_SAMPLE (703 records with rs-v4-scanner symbolMeta)
  - LEGACY_NO_META_APPEARANCE (79 pre-12/09 records lacking symbolMeta)
  - Uncovered scan schedule gaps (detected from scanTime intervals)
"""

from __future__ import annotations

import argparse
import json
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from db import ScannerDB
from event_engine import (
    display_symbol_of,
    infer_events_from_observation_record,
)
from market_calendar import (
    TZ_UTC,
    detect_scan_gaps,
    infer_market,
    load_rules_config,
    market_timeframes,
    parse_iso_dt,
    to_utc_iso,
)


def import_observation_file(
    observation_path: str | Path,
    db_path: str | Path,
    export_json_path: Optional[str | Path] = None,
    now_utc: Optional[datetime] = None,
    rules_path: Optional[Path] = None,
    auto_export_upgrade_feed: bool = True,
    strict_same_round: bool = False,
) -> Dict[str, Any]:
    cfg = load_rules_config(rules_path)
    rule_version = cfg.get("ruleVersion", "rs_v2.0.0")
    obs_path = Path(observation_path)
    obs = json.loads(obs_path.read_text(encoding="utf-8"))

    # Use observation updatedAt as reference 'now' if caller didn't pass now_utc
    ref_now = now_utc or parse_iso_dt(obs.get("updatedAt")) or datetime.now(TZ_UTC)
    ref_now = ref_now.astimezone(TZ_UTC)
    detected_fallback = to_utc_iso(ref_now)

    watch_list = next((l for l in obs.get("lists", []) if l.get("id") == "watch_observation"), None)
    s_focus_list = next((l for l in obs.get("lists", []) if l.get("id") == "s_focus"), None)
    if not watch_list:
        raise ValueError("observation.json does not contain 'watch_observation' list")

    run_id = f"import_obs_{ref_now.strftime('%Y%m%dT%H%M%SZ')}"

    total_entries = 0
    known_meta_entries = 0
    legacy_no_meta_entries = 0
    events_created = 0
    events_updated = 0
    scan_times_by_market: Dict[str, set[str]] = {"CRYPTO": set(), "TW": set(), "US": set()}

    with ScannerDB(db_path) as db:
        db.start_run(
            run_id=run_id,
            run_type="import_observation",
            market_scope="ALL",
            rule_version=rule_version,
            metadata={"sourceFile": str(obs_path.name), "observationUpdatedAt": obs.get("updatedAt")},
        )

        # In-memory symbol state cache during chronological replay
        states_cache: Dict[str, Dict[str, Any]] = {}
        symbol_meta = watch_list.get("symbolMeta") or {}

        # Categories in observation.json are newest-first; iterate oldest -> newest
        categories = list(reversed(watch_list.get("categories") or []))
        for cat in categories:
            cname = cat.get("name") or "未分類"
            for sym_raw in cat.get("symbols") or []:
                total_entries += 1
                inst_id = sym_raw.strip().upper()
                meta = symbol_meta.get(f"{cname}::{sym_raw}") or symbol_meta.get(f"{cname}::{inst_id}")
                if meta:
                    known_meta_entries += 1
                    mkt = infer_market(inst_id, meta.get("market"))
                    if meta.get("scanTime"):
                        scan_times_by_market.setdefault(mkt, set()).add(meta["scanTime"])
                else:
                    legacy_no_meta_entries += 1
                    mkt = infer_market(inst_id)

                prev_state = states_cache.get(inst_id) or db.get_symbol_state(inst_id)
                evs, new_state = infer_events_from_observation_record(
                    instrument_id=inst_id,
                    category_name=cname,
                    meta=meta,
                    prev_state=prev_state,
                    detected_at_iso=detected_fallback,
                    now_utc=ref_now,
                    cfg=cfg,
                )
                states_cache[inst_id] = new_state

                high_tf, low_tf = market_timeframes(mkt)
                history_rows: List[Dict[str, Any]] = []
                cursor_update = None
                if meta:
                    candle_close_iso = meta.get("dataTime") or meta.get("scanTime") or detected_fallback
                    history_rows.append({
                        "market": mkt,
                        "instrument_id": inst_id,
                        "display_symbol": display_symbol_of(inst_id),
                        "timeframe": str(meta.get("lowTf") or low_tf).upper(),
                        "candle_close_time": candle_close_iso,
                        "scan_time": meta.get("scanTime") or detected_fallback,
                        "grade": meta.get("grade"),
                        "previous_grade": meta.get("previousGrade"),
                        "breakout_time": meta.get("breakoutTime"),
                        "low_pattern": meta.get("lowPattern"),
                        "spread_pct": meta.get("spreadPct"),
                        "dist_ma60_pct": meta.get("distMa60Pct"),
                        "volume_ratio_prev": meta.get("volumeRatioPrev"),
                        "volume_ratio_20avg": meta.get("volumeRatio20Avg"),
                        "prior_high": meta.get("priorHigh"),
                        "base_low": meta.get("baseLow"),
                        "ohlcv_ref": {},
                        "features": {
                            "lowFeatures": meta.get("lowFeatures") or [],
                            "confirmation": meta.get("confirmation") or [],
                            "waiting": meta.get("waiting") or [],
                            "keyLevel": meta.get("keyLevel") or {},
                            "sources": meta.get("sources") or [],
                        },
                        "data_quality": "KNOWN_META_SAMPLE",
                        "rule_version": rule_version,
                    })
                    dt_close = parse_iso_dt(candle_close_iso)
                    if dt_close:
                        cursor_update = (mkt, inst_id, str(meta.get("lowTf") or low_tf).upper(), to_utc_iso(dt_close), "OK")

                c, u = db.persist_symbol_batch(
                    run_id=run_id,
                    events=evs,
                    symbol_state=new_state,
                    history_rows=history_rows,
                    cursor_update=cursor_update,
                )
                events_created += c
                events_updated += u

        # Overlay s_focus if any symbol in s_focus has newer scanTime or wasn't in watch_observation
        if s_focus_list:
            sf_meta = s_focus_list.get("symbolMeta") or {}
            for cat in s_focus_list.get("categories") or []:
                cname = cat.get("name") or ""
                for sym_raw in cat.get("symbols") or []:
                    inst_id = sym_raw.strip().upper()
                    meta = sf_meta.get(f"{cname}::{sym_raw}") or sf_meta.get(f"{cname}::{inst_id}")
                    if not meta:
                        continue
                    prev_state = states_cache.get(inst_id) or db.get_symbol_state(inst_id)
                    if prev_state and prev_state.get("last_scan_time") == meta.get("scanTime") and prev_state.get("current_grade") == meta.get("grade"):
                        continue
                    evs, new_state = infer_events_from_observation_record(
                        instrument_id=inst_id,
                        category_name=f"s_focus::{cname}",
                        meta=meta,
                        prev_state=prev_state,
                        detected_at_iso=detected_fallback,
                        now_utc=ref_now,
                        cfg=cfg,
                    )
                    states_cache[inst_id] = new_state
                    c, u = db.persist_symbol_batch(run_id=run_id, events=evs, symbol_state=new_state, history_rows=[])
                    events_created += c
                    events_updated += u

        db.finish_run(
            run_id=run_id,
            status="success",
            symbols_total=len(states_cache),
            symbols_succeeded=len(states_cache),
            symbols_failed=0,
            events_created=events_created,
            events_updated=events_updated,
        )

        # Compute uncovered schedule gaps for Research Lab
        crypto_gaps = detect_scan_gaps(sorted(scan_times_by_market["CRYPTO"]), expected_max_gap_hours=8.0)
        tw_gaps = detect_scan_gaps(sorted(scan_times_by_market["TW"]), expected_max_gap_hours=30.0)
        us_gaps = detect_scan_gaps(sorted(scan_times_by_market["US"]), expected_max_gap_hours=30.0)

        extra_health = {
            "sourceObservationUpdatedAt": obs.get("updatedAt"),
            "sourceScanner": obs.get("source"),
            "importSummary": {
                "totalEntries": total_entries,
                "uniqueSymbols": len(states_cache),
                "knownMetaSamples": known_meta_entries,
                "legacyNoMetaAppearances": legacy_no_meta_entries,
                "eventsCreated": events_created,
                "eventsUpdated": events_updated,
                "caveat": "現有 observation.json 為既有掃描時段樣本（非全市場逐根 K 棒紀錄），79 筆舊資料缺少 symbolMeta 僅標記為歷史出現，未補造評級。",
            },
            "sourceObservationUpdatedAt": obs.get("updatedAt"),
            "scheduleGaps": {
                "CRYPTO": crypto_gaps,
                "TW": tw_gaps,
                "US": us_gaps,
            },
        }

        exported = None
        if export_json_path:
            exported = db.export_scanner_events_json(
                out_path=export_json_path,
                latest_limit=int(cfg.get("export", {}).get("latestEventsLimit", 200)),
                history_page_size=int(cfg.get("export", {}).get("historyPageSize", 250)),
                extra_scan_health=extra_health,
                observation_path=obs_path,
                auto_export_upgrade_feed=auto_export_upgrade_feed,
                strict_same_round=strict_same_round,
            )

    return {
        "run_id": run_id,
        "total_entries": total_entries,
        "unique_symbols": len(states_cache),
        "known_meta_entries": known_meta_entries,
        "legacy_no_meta_entries": legacy_no_meta_entries,
        "events_created": events_created,
        "events_updated": events_updated,
        "exported_events": len(exported["latestEvents"]) if exported else 0,
        "upgrade_feed_exported": bool(export_json_path and auto_export_upgrade_feed),
        "crypto_gaps": len(crypto_gaps),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Import observation.json into RS Scanner v2 SQLite DB and export scanner-events.json + upgrade-breakout-feed.json")
    parser.add_argument("--observation", required=True, help="Path to observation.json")
    parser.add_argument("--db", required=True, help="Path to SQLite DB file")
    parser.add_argument("--export", default=None, help="Output path for scanner-events.json")
    parser.add_argument("--no-upgrade-feed", action="store_true", help="Skip automatic sibling upgrade-breakout-feed.json export")
    parser.add_argument("--strict-same-round", action="store_true", help="Fail-closed if observation.json updatedAt does not match scanner-events sourceObservationUpdatedAt")
    args = parser.parse_args()
    summary = import_observation_file(
        args.observation,
        args.db,
        args.export,
        auto_export_upgrade_feed=not args.no_upgrade_feed,
        strict_same_round=args.strict_same_round,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
