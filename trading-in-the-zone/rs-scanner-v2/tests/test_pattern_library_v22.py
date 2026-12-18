#!/usr/bin/env python3
"""RS Scanner V2.2 — Backend Acceptance Test Suite (Section 20 Criteria #1, #2, #5, #6, #8, #9, #11, #12)."""

from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from astra_research import get_astra_quota_status, request_manual_astra_research
from db import ScannerDB
from event_engine import compute_ma, infer_events_from_observation_record
from market_calendar import TZ_UTC
from notion_selective_importer import evaluate_notion_record
from pattern_library import (
    build_cases_from_db,
    canonical_case_id,
    classify_pattern_tags,
    evaluate_case_outcome,
    export_pattern_library_json,
    slice_candles_as_of,
    strict_crypto_source_of,
)
from seed_preview_library import _gen_dual_tf_scenario, seed_labeled_showcase_cases


class TestPatternLibraryV22Acceptance(unittest.TestCase):
    def test_01_repeated_scans_same_setup_never_duplicate_case(self):
        """Criterion #1: Same setup scanned 10 times produces strictly ONE pattern_case."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "t1.sqlite"
            with ScannerDB(db_path) as db:
                db.start_run("r1", "scheduled", "CRYPTO", "rs_v2.0.0")
                prev = None
                for k in range(10):
                    ts = (datetime(2026, 12, 10, 8, 0, tzinfo=TZ_UTC) + timedelta(hours=k * 4)).isoformat()
                    meta = {
                        "grade": "B", "previousGrade": "B" if k else None, "market": "加密貨幣",
                        "scanTime": ts, "dataTime": ts, "highTf": "4H", "lowTf": "30M",
                        "breakoutTime": "2026-12-09T12:00:00+08:00", "priorHigh": 10.0,
                        "lowPattern": "緩步向上", "confirmation": [], "waiting": ["回踩後轉強"],
                        "spreadPct": 2.5, "distMa60Pct": 5.0,
                    }
                    evs, prev = infer_events_from_observation_record("BINANCE:DUPUSDT.P", f"cat_{k}", meta, prev, ts)
                    db.persist_symbol_batch("r1", evs, prev, [])

                r1 = build_cases_from_db(db, fetch_live=False)
                r2 = build_cases_from_db(db, fetch_live=False)
                self.assertEqual(r1["cases_created"], 1)
                self.assertEqual(r2["cases_created"], 0, "Re-running must NOT duplicate existing setup case")
                cnt = db.conn.execute("SELECT COUNT(*) FROM pattern_cases").fetchone()[0]
                self.assertEqual(cnt, 1)

    def test_02_dual_timeframe_same_as_of_cutoff(self):
        """Criterion #2: Both high_tf and low_tf slices strictly honor the exact same as_of_time cutoff."""
        start = datetime(2026, 11, 20, 0, 0, tzinfo=TZ_UTC)
        hc, lc, info = _gen_dual_tf_scenario("continued_b2s", "CRYPTO", start, 100.0)
        as_of_ms = hc[info["s2_idx"]]["closeTime"]

        hs = slice_candles_as_of(hc, as_of_ms, "CRYPTO", "4H")
        ls = slice_candles_as_of(lc, as_of_ms, "CRYPTO", "30M")
        self.assertGreater(len(hs), 60)
        self.assertGreater(len(ls), 60)
        self.assertTrue(all(c["closeTime"] <= as_of_ms for c in hs))
        self.assertTrue(all(c["closeTime"] <= as_of_ms for c in ls))
        self.assertLess(len(hs), len(hc), "Future high_tf bars must be excluded")
        self.assertLess(len(ls), len(lc), "Future low_tf bars must be excluded")

    def test_05_06_failures_unconfirmed_pending_saved_and_b2s_not_success(self):
        """Criteria #5 & #6: Failures (INVALIDATED), Unconfirmed (NOT_CONFIRMED), and PENDING are saved separately; B->S alone is NOT success."""
        start = datetime(2026, 11, 20, 0, 0, tzinfo=TZ_UTC)
        # B -> S upgrade that immediately suffers a FALSE BREAKOUT!
        hc, lc, info = _gen_dual_tf_scenario("false_breakout", "CRYPTO", start, 10.0)
        b2s_events = [
            {"event_type": "HTF_BREAKOUT", "event_time": datetime.fromtimestamp(hc[info["s2_idx"]]["closeTime"] / 1000.0, tz=TZ_UTC).isoformat(), "curr_grade": "B", "prev_grade": None},
            {"event_type": "GRADE_UPGRADE", "event_time": datetime.fromtimestamp(hc[info["s2_idx"] + 1]["closeTime"] / 1000.0, tz=TZ_UTC).isoformat(), "curr_grade": "S", "prev_grade": "B"},
        ]
        outcome = evaluate_case_outcome(
            market="CRYPTO", events=b2s_events, high_candles=hc, low_candles=lc,
            eval_start_iso=b2s_events[0]["event_time"],
            breakout_level=info["breakout_level"], base_low=info["invalidation_level"],
        )
        self.assertEqual(outcome["outcome_status"], "INVALIDATED", "B->S false breakout MUST be INVALIDATED, never success")
        self.assertTrue(outcome["outcome_metrics"]["bToSUpgraded"])
        tags = classify_pattern_tags({"grade": "S", "previousGrade": "B"}, b2s_events, outcome)
        self.assertIn("E_B_TO_S_UPGRADE", tags)
        self.assertIn("I_FALSE_BREAKOUT", tags)
        self.assertNotIn("K_B_GRADE_UNCONFIRMED", tags, "Failure and Unconfirmed MUST be strictly separated")

        # Separate check: Unconfirmed B-grade -> NOT_CONFIRMED (distinct from INVALIDATED!)
        hc_u, lc_u, info_u = _gen_dual_tf_scenario("unconfirmed_b", "CRYPTO", start, 10.0)
        u_evs = [{"event_type": "HTF_BREAKOUT", "event_time": datetime.fromtimestamp(hc_u[info_u["s2_idx"]]["closeTime"] / 1000.0, tz=TZ_UTC).isoformat(), "curr_grade": "B"}]
        out_u = evaluate_case_outcome(
            market="CRYPTO", events=u_evs, high_candles=hc_u, low_candles=lc_u,
            eval_start_iso=u_evs[0]["event_time"],
            breakout_level=info_u["breakout_level"], base_low=info_u["invalidation_level"],
            now_utc=datetime(2026, 12, 20, 0, 0, tzinfo=TZ_UTC),
        )
        self.assertEqual(out_u["outcome_status"], "NOT_CONFIRMED")
        tags_u = classify_pattern_tags({"grade": "B"}, u_evs, out_u)
        self.assertIn("K_B_GRADE_UNCONFIRMED", tags_u)
        self.assertNotIn("J_STRUCTURE_BREAKDOWN", tags_u)

    def test_08_persistence_across_restart_and_live_cache_prune(self):
        """Criterion #8: Cases, snapshots, and permanent case candles survive restart AND live candles table pruning."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "persist.sqlite"
            with ScannerDB(db_path) as db:
                added = seed_labeled_showcase_cases(db)
                self.assertEqual(added, 7)
                # Simulate general live `candles` cache purge!
                db.conn.execute("DELETE FROM candles")
                db.conn.commit()

            # Re-open brand-new SQLite connection (simulating host restart)
            with ScannerDB(db_path) as db2:
                cases_n = db2.conn.execute("SELECT COUNT(*) FROM pattern_cases").fetchone()[0]
                snaps_n = db2.conn.execute("SELECT COUNT(*) FROM pattern_snapshots").fetchone()[0]
                arch_n = db2.conn.execute("SELECT COUNT(*) FROM pattern_case_candles").fetchone()[0]
                self.assertEqual(cases_n, 7)
                self.assertGreaterEqual(snaps_n, 24)
                self.assertGreater(arch_n, 4000, "Archived pattern_case_candles must survive live candles cache cleanup")

    def test_09_insufficient_data_not_fabricated_and_strict_futures_vs_spot(self):
        """Criterion #9: Insufficient legacy data is marked INSUFFICIENT_DATA without fabricating outcomes; Futures/Spot strictly separated."""
        self.assertEqual(strict_crypto_source_of("BINANCE:BTCUSDT.P"), "BN-FUT")
        self.assertEqual(strict_crypto_source_of("BINANCE:BTCUSDT"), "BN-SPOT")

        legacy_ev = [{"event_type": "FIRST_SEEN", "event_time": "2026-12-03T20:00:00+08:00", "data_quality": "LEGACY_NO_META_APPEARANCE"}]
        out = evaluate_case_outcome("CRYPTO", legacy_ev, [], [], "2026-12-03T20:00:00+08:00", None, None)
        self.assertEqual(out["outcome_status"], "INSUFFICIENT_DATA")
        self.assertIsNone(out["mfe"])
        self.assertIsNone(out["mae"])

        # Notion selective triage rejects outdated/incomplete records without touching Notion
        bad = evaluate_notion_record({"symbol": "BTCUSDT.P", "date": "2026-05-01", "timeframe": "4H", "reconstructable": False, "strategy_compatible": False})
        self.assertFalse(bad["eligible_for_quantitative_case"])
        self.assertEqual(bad["classification"], "HISTORICAL_REFERENCE_ONLY")
        good = evaluate_notion_record({"symbol": "BINANCE:BTCUSDT.P", "date": "2026-12-10T08:00:00Z", "timeframe": "4H", "reconstructable": True, "strategy_compatible": True})
        self.assertTrue(good["eligible_for_quantitative_case"])

    def test_11_works_without_astra_and_enforces_cache_and_quota(self):
        """Criterion #11: Pattern library builds with 0 Astra calls; Astra reuses cache and degrades gracefully on quota exhaustion."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "astra.sqlite"
            out_dir = Path(tmp) / "out"
            with ScannerDB(db_path) as db:
                seed_labeled_showcase_cases(db)
                idx = export_pattern_library_json(db, out_dir)
                self.assertEqual(idx["counts"]["totalCases"], 7)
                self.assertFalse(idx["astraQuotaConfig"]["autoCallEnabled"])

                # Quota starts at 0 calls
                q0 = get_astra_quota_status(db)
                self.assertEqual(q0["daily"]["usedCalls"], 0)

                # Manual Astra invocation with mock runner -> succeeds once, then second call hits CACHE (0 extra calls!)
                cid = db.conn.execute("SELECT case_id FROM pattern_cases LIMIT 1").fetchone()[0]
                sid = db.conn.execute("SELECT snapshot_id FROM pattern_snapshots WHERE case_id = ? LIMIT 1", (cid,)).fetchone()[0]
                calls = {"n": 0}
                def mock_runner(ctx):
                    calls["n"] += 1
                    return {"key_levels": {"breakout_level": 123.4}, "reasoning_summary": "mock", "confidence": 0.77, "token_usage": {"input_tokens": 500, "output_tokens": 200, "total_tokens": 700}}

                r1 = request_manual_astra_research(db, cid, sid, "rs_v2.0.0", model_version="astra-test-m1", prompt_version="p_test", llm_runner=mock_runner)
                self.assertEqual(r1["status"], "OK")
                r2 = request_manual_astra_research(db, cid, sid, "rs_v2.0.0", model_version="astra-test-m1", prompt_version="p_test", llm_runner=mock_runner)
                self.assertEqual(r2["status"], "CACHED")
                self.assertEqual(calls["n"], 1, "Identical snapshot/model/rule/prompt MUST reuse cached result without spending tokens")

                # Exhaust daily quota (5 calls) -> 6th call returns QUOTA_EXCEEDED without raising!
                for i in range(4):
                    request_manual_astra_research(db, cid, sid, "rs_v2.0.0", model_version=f"astra-m-{i}", prompt_version="p_test", llm_runner=mock_runner)
                r_over = request_manual_astra_research(db, cid, sid, "rs_v2.0.0", model_version="astra-over", prompt_version="p_test", llm_runner=mock_runner)
                self.assertEqual(r_over["status"], "QUOTA_EXCEEDED")

    def test_12_incremental_migration_preserves_existing_v21_human_feedback(self):
        """Criterion #12: Incremental V2.2 migration upgrades pre-existing V2.1 human_feedback table without losing rows."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "v21_upgrade.sqlite"
            # Simulate a pre-existing V2.1 SQLite DB with V2.1 human_feedback (no case_id/is_bookmark columns yet)
            conn = sqlite3.connect(str(db_path))
            conn.executescript((ROOT / "sql" / "schema_sqlite.sql").read_text(encoding="utf-8"))
            conn.execute("""
                CREATE TABLE human_feedback (
                  feedback_id TEXT PRIMARY KEY,
                  instrument_id TEXT,
                  display_symbol TEXT,
                  market TEXT,
                  setup_id TEXT,
                  event_id TEXT,
                  feedback_at TEXT NOT NULL,
                  feedback_type TEXT NOT NULL,
                  user_text TEXT NOT NULL DEFAULT '',
                  source TEXT NOT NULL DEFAULT 'web_card',
                  ai_judgment TEXT,
                  rule_version TEXT,
                  market_context TEXT,
                  research_status TEXT NOT NULL DEFAULT 'PENDING'
                )
            """)
            conn.execute(
                "INSERT INTO human_feedback (feedback_id, instrument_id, feedback_at, feedback_type, user_text) VALUES ('fb_old_1', 'BINANCE:BTCUSDT.P', '2026-12-18T00:00:00Z', 'POSITIVE_CASE', 'V2.1 preserved note')"
            )
            conn.commit()
            conn.close()

            # Now open via ScannerDB -> runs incremental V2.2 migration cleanly!
            with ScannerDB(db_path) as db:
                cols = {r["name"] for r in db.conn.execute("PRAGMA table_info(human_feedback)").fetchall()}
                self.assertIn("case_id", cols)
                self.assertIn("is_bookmark", cols)
                self.assertIn("research_priority", cols)
                preserved = db.conn.execute("SELECT user_text FROM human_feedback WHERE feedback_id = 'fb_old_1'").fetchone()
                self.assertEqual(preserved["user_text"], "V2.1 preserved note")


if __name__ == "__main__":
    unittest.main(verbosity=2)
