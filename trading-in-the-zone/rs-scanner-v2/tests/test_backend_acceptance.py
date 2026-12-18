#!/usr/bin/env python3
"""RS Scanner v2.0 — Backend Acceptance Tests (Section 14 Criteria #1, #2, #5, #6, #7, #8, #11)."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from catchup_scanner import FetchError, run_catchup_scan
from db import ScannerDB
from event_engine import (
    infer_events_from_observation_record,
    replay_candles_chronologically,
)
from import_observation import import_observation_file
from market_calendar import (
    TZ_NY,
    TZ_TAIPEI,
    TZ_UTC,
    expected_latest_closed_candle,
    is_candle_closed,
    is_market_open,
    is_trading_day,
    to_utc_iso,
)


def make_synthetic_candles(start_utc: datetime, count: int, step_minutes: int, breakout_at: int | None = None, pin_at: int | None = None, include_unclosed_tail: bool = False):
    """Build deterministic OHLCV candles with optional breakout and lower-shadow pin bar."""
    candles = []
    price = 100.0
    for i in range(count):
        open_dt = start_utc + timedelta(minutes=i * step_minutes)
        close_dt = open_dt + timedelta(minutes=step_minutes)
        # Steady gentle upward base
        o = price
        c = price * 1.001
        h = c * 1.003
        l = o * 0.997
        vol = 1000.0

        if breakout_at is not None and i == breakout_at:
            # Clear breakout above prior 20 highs + 4x volume spike
            prior_max = max(x["high"] for x in candles[max(0, i - 20):i])
            o = prior_max * 0.995
            c = prior_max * 1.04
            h = c * 1.005
            l = o * 0.998
            vol = 5000.0
        elif breakout_at is not None and i > breakout_at:
            o = price
            c = price * 1.002
            h = c * 1.004
            l = o * 0.998
            vol = 1100.0

        if pin_at is not None and i == pin_at:
            # Long lower wick touching MA30 area and closing green
            o = price * 0.99
            c = price * 0.994  # small green body = 0.004 * price
            l = price * 0.965  # lower wick = 0.025 * price (> 2 * body)
            h = c * 1.002
            vol = 2600.0

        candles.append({
            "time": int(open_dt.timestamp() * 1000),
            "closeTime": int(close_dt.timestamp() * 1000),
            "open": round(o, 4),
            "high": round(h, 4),
            "low": round(l, 4),
            "close": round(c, 4),
            "volume": vol,
            "quoteVolume": round(c * vol, 2),
        })
        price = c

    if include_unclosed_tail:
        last_close = datetime.fromtimestamp(candles[-1]["closeTime"] / 1000.0, tz=TZ_UTC)
        # Future close time (unclosed candle with giant fake breakout that MUST be ignored!)
        candles.append({
            "time": int(last_close.timestamp() * 1000),
            "closeTime": int((last_close + timedelta(minutes=step_minutes)).timestamp() * 1000),
            "open": price,
            "high": price * 1.30,
            "low": price,
            "close": price * 1.25,
            "volume": 999999.0,
            "quoteVolume": price * 1.25 * 999999.0,
        })
    return candles


class TestRSScannerV2BackendAcceptance(unittest.TestCase):
    def test_01_same_symbol_10_scans_unchanged_merges_single_state(self):
        """Criterion #1: Same symbol appears 10 consecutive times with unchanged structure -> 1 state, no duplicate breakout events."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "test1.sqlite"
            with ScannerDB(db_path) as db:
                db.start_run("r1", "scheduled", "CRYPTO", "rs_v2.0.0")
                prev_state = None
                for k in range(10):
                    scan_t = (datetime(2026, 12, 10, 9, 0, tzinfo=TZ_UTC) + timedelta(hours=k * 4)).isoformat()
                    meta = {
                        "grade": "B",
                        "previousGrade": "B" if k > 0 else None,
                        "market": "加密貨幣",
                        "scanTime": scan_t,
                        "dataTime": scan_t,
                        "highTf": "4H",
                        "lowTf": "30M",
                        "breakoutTime": "2026-12-09T12:00:00+08:00",
                        "priorHigh": 1.25,
                        "lowPattern": "緩步向上",
                        "lowFeatures": ["MA30>MA45>MA60"],
                        "confirmation": [],
                        "waiting": ["回踩後轉強"],
                        "spreadPct": 3.0,
                        "distMa60Pct": 6.0,
                    }
                    evs, prev_state = infer_events_from_observation_record(
                        "BINANCE:TESTUSDT.P", f"2026-12-10 {k:02d}00｜Crypto", meta, prev_state, scan_t
                    )
                    db.persist_symbol_batch("r1", evs, prev_state, [])

                states = db.conn.execute("SELECT * FROM symbol_state").fetchall()
                self.assertEqual(len(states), 1)
                self.assertEqual(states[0]["seen_count"], 10)

                bo_events = db.conn.execute(
                    "SELECT * FROM signal_events WHERE event_type = 'HTF_BREAKOUT'"
                ).fetchall()
                self.assertEqual(len(bo_events), 1, "HTF_BREAKOUT must NOT duplicate across 10 scans of same setup")
                self.assertEqual(bo_events[0]["seen_count"], 10)

    def test_02_grade_upgrade_b_to_s_updates_immediately(self):
        """Criterion #2: Grade upgrade B -> S updates symbol_state and creates GRADE_UPGRADE event immediately."""
        meta_b = {
            "grade": "B", "previousGrade": None, "market": "加密貨幣",
            "scanTime": "2026-12-17T16:00:00+08:00", "dataTime": "2026-12-17T15:30:00+08:00",
            "highTf": "4H", "lowTf": "30M", "breakoutTime": "2026-12-14T08:00:00+08:00",
            "lowPattern": "緩步向上", "confirmation": [], "waiting": ["回踩後轉強"],
            "spreadPct": 2.1, "distMa60Pct": 5.5,
        }
        evs1, st1 = infer_events_from_observation_record("BINANCE:SAPIENUSDT.P", "2026-12-17 1600｜Crypto", meta_b, None, meta_b["scanTime"])
        self.assertEqual(st1["current_grade"], "B")

        meta_s = {
            **meta_b,
            "grade": "S", "previousGrade": "B",
            "scanTime": "2026-12-17T22:00:00+08:00", "dataTime": "2026-12-17T21:30:00+08:00",
            "lowPattern": "上漲後縮量回檔再上漲", "confirmation": ["高週期回測突破區守穩"], "waiting": [],
        }
        evs2, st2 = infer_events_from_observation_record("BINANCE:SAPIENUSDT.P", "2026-12-17 2200｜Crypto", meta_s, st1, meta_s["scanTime"])
        self.assertEqual(st2["current_grade"], "S")
        self.assertEqual(st2["phase"], "UPGRADED")
        self.assertEqual(st2["current_setup_id"], st1["current_setup_id"], "Same breakout wave keeps same setup_id")
        up_evs = [e for e in evs2 if e["event_type"] == "GRADE_UPGRADE"]
        self.assertEqual(len(up_evs), 1)
        self.assertEqual(up_evs[0]["prev_grade"], "B")
        self.assertEqual(up_evs[0]["curr_grade"], "S")

    def test_05_06_offline_8h_catchup_and_idempotent_rerun(self):
        """Criteria #5 & #6: Offline 8h catch-up discovers missed events with backfilled=True, and re-running same window produces 0 duplicates."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "catchup.sqlite"
            export_path = Path(tmp) / "scanner-events.json"

            # 80 bars of 4H (ending at 2026-12-17 16:00Z); breakout occurs at bar 78 (inside the 8h offline window!)
            now_utc = datetime(2026, 12, 17, 16, 5, tzinfo=TZ_UTC)
            start_4h = now_utc.replace(minute=0, second=0, microsecond=0) - timedelta(hours=4 * 80)
            candles_4h = make_synthetic_candles(start_4h, 80, 240, breakout_at=78)

            start_30m = now_utc.replace(minute=0, second=0, microsecond=0) - timedelta(minutes=30 * 90)
            candles_30m = make_synthetic_candles(start_30m, 90, 30, breakout_at=75, pin_at=86)

            # Seed cursor 8 hours before now_utc
            cursor_8h_ago = to_utc_iso(now_utc.replace(minute=0, second=0, microsecond=0) - timedelta(hours=8))
            with ScannerDB(db_path) as db:
                db.start_run("seed", "manual", "CRYPTO", "rs_v2.0.0")
                db.persist_symbol_batch("seed", [], None, [], cursor_update=("CRYPTO", "BINANCE:CATCHUSDT.P", "4H", cursor_8h_ago, "OK"))
                db.persist_symbol_batch("seed", [], None, [], cursor_update=("CRYPTO", "BINANCE:CATCHUSDT.P", "30M", cursor_8h_ago, "OK"))

            def mock_fetcher(market, inst, tf, limit):
                return candles_4h if tf == "4H" else candles_30m

            # First catch-up scan after 8h downtime
            r1 = run_catchup_scan(
                db_path=db_path,
                targets=[("CRYPTO", "BINANCE:CATCHUSDT.P")],
                fetcher=mock_fetcher,
                now_utc=now_utc,
                backfilled=True,
                export_json_path=export_path,
            )
            self.assertEqual(r1["failed"], 0)
            self.assertGreater(r1["events_created"], 0, "Should discover events inside the 8h window")

            with ScannerDB(db_path) as db:
                evs = db.conn.execute("SELECT * FROM signal_events").fetchall()
                self.assertTrue(all(e["backfilled"] == 1 for e in evs))
                self.assertTrue(any(e["event_type"] == "HTF_BREAKOUT" for e in evs))
                count_after_first = len(evs)

            # Second catch-up scan on the EXACT same window -> must produce ZERO duplicate events!
            r2 = run_catchup_scan(
                db_path=db_path,
                targets=[("CRYPTO", "BINANCE:CATCHUSDT.P")],
                fetcher=mock_fetcher,
                now_utc=now_utc,
                backfilled=True,
            )
            self.assertEqual(r2["events_created"], 0)
            self.assertEqual(r2["skipped_up_to_date"], 2)

            # Even if cursor is manually rewound to force replay, event_id deduplication prevents duplicates!
            with ScannerDB(db_path) as db:
                db.conn.execute("UPDATE scan_cursor SET last_closed_candle_time = ?", (cursor_8h_ago,))
                db.conn.commit()
            r3 = run_catchup_scan(
                db_path=db_path,
                targets=[("CRYPTO", "BINANCE:CATCHUSDT.P")],
                fetcher=mock_fetcher,
                now_utc=now_utc,
                backfilled=True,
            )
            self.assertEqual(r3["events_created"], 0, "Replay of same window must NEVER mint duplicate event_ids")
            with ScannerDB(db_path) as db:
                self.assertEqual(db.conn.execute("SELECT COUNT(*) FROM signal_events").fetchone()[0], count_after_first)

    def test_07_interrupted_catchup_resumes_without_skipping(self):
        """Criterion #7: Mid-run crash does NOT advance unprocessed cursors; retry completes cleanly."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "resume.sqlite"
            now_utc = datetime(2026, 12, 17, 16, 5, tzinfo=TZ_UTC)
            start_4h = now_utc.replace(minute=0, second=0, microsecond=0) - timedelta(hours=4 * 75)
            c4h = make_synthetic_candles(start_4h, 75, 240, breakout_at=72)
            start_30m = now_utc.replace(minute=0, second=0, microsecond=0) - timedelta(minutes=30 * 80)
            c30m = make_synthetic_candles(start_30m, 80, 30, breakout_at=72)

            def mock_fetcher(market, inst, tf, limit):
                return c4h if tf == "4H" else c30m

            targets = [("CRYPTO", "BINANCE:AAAUSDT.P"), ("CRYPTO", "BINANCE:BBBUSDT.P")]
            # Crash after 2 units (AAA 4H + AAA 30M done; BBB untouched!)
            r_crash = run_catchup_scan(db_path, targets, fetcher=mock_fetcher, now_utc=now_utc, fail_after_count=2)
            self.assertTrue(r_crash["interrupted"])
            self.assertEqual(r_crash["succeeded"], 2)

            with ScannerDB(db_path) as db:
                self.assertIsNotNone(db.get_cursor("CRYPTO", "BINANCE:AAAUSDT.P", "4H"))
                self.assertIsNone(db.get_cursor("CRYPTO", "BINANCE:BBBUSDT.P", "4H"), "Unprocessed symbol cursor must remain empty")

            # Resume without crash -> skips AAA (already up to date), processes BBB completely!
            r_resume = run_catchup_scan(db_path, targets, fetcher=mock_fetcher, now_utc=now_utc)
            self.assertFalse(r_resume["interrupted"])
            self.assertEqual(r_resume["skipped_up_to_date"], 2)
            self.assertEqual(r_resume["succeeded"], 2)
            with ScannerDB(db_path) as db:
                self.assertIsNotNone(db.get_cursor("CRYPTO", "BINANCE:BBBUSDT.P", "4H"))
                self.assertIsNotNone(db.get_cursor("CRYPTO", "BINANCE:BBBUSDT.P", "30M"))

    def test_08_unclosed_bar_api_error_holidays_and_dst(self):
        """Criterion #8: Unclosed candle excluded, API error preserves state & cursor, insufficient data flagged, holidays & DST handled."""
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "edge.sqlite"
            now_utc = datetime(2026, 12, 17, 16, 10, tzinfo=TZ_UTC)
            start_4h = datetime(2026, 12, 17, 16, 0, tzinfo=TZ_UTC) - timedelta(hours=4 * 70)

            # 1. Unclosed candle has massive fake breakout -> MUST be excluded!
            c_with_unclosed = make_synthetic_candles(start_4h, 70, 240, breakout_at=None, include_unclosed_tail=True)
            rep = replay_candles_chronologically(
                "CRYPTO", "BINANCE:UNCLOSED.P", "4H", c_with_unclosed, None, None, now_utc=now_utc
            )
            self.assertEqual(rep["status"], "OK")
            self.assertFalse(any(e["event_type"] == "HTF_BREAKOUT" for e in rep["events"]), "Unclosed bar MUST NOT trigger breakout")

            # 2. Insufficient warmup (<65 bars) -> returns INSUFFICIENT_DATA, never fabricates signals
            rep_short = replay_candles_chronologically(
                "CRYPTO", "BINANCE:NEWCOIN.P", "4H", c_with_unclosed[:30], None, None, now_utc=now_utc
            )
            self.assertEqual(rep_short["status"], "INSUFFICIENT_DATA")
            self.assertEqual(rep_short["events"], [])

            # 3. API FetchError -> does NOT clear existing symbol_state or advance cursor
            with ScannerDB(db_path) as db:
                db.start_run("seed", "manual", "CRYPTO", "rs_v2.0.0")
                _, st = infer_events_from_observation_record(
                    "BINANCE:KEEPUSDT.P", "2026-12-17 1600｜Crypto",
                    {"grade": "S", "market": "加密貨幣", "scanTime": "2026-12-17T16:00:00+08:00", "dataTime": "2026-12-17T15:30:00+08:00"},
                    None, "2026-12-17T16:00:00+08:00"
                )
                db.persist_symbol_batch("seed", [], st, [], cursor_update=("CRYPTO", "BINANCE:KEEPUSDT.P", "4H", "2026-12-17T08:00:00Z", "OK"))

            def failing_fetcher(m, s, tf, lim):
                raise FetchError("HTTP 502 upstream timeout")

            r_err = run_catchup_scan(db_path, [("CRYPTO", "BINANCE:KEEPUSDT.P")], fetcher=failing_fetcher, now_utc=now_utc)
            self.assertEqual(r_err["failed"], 2)
            with ScannerDB(db_path) as db:
                cur = db.get_cursor("CRYPTO", "BINANCE:KEEPUSDT.P", "4H")
                self.assertEqual(cur["last_closed_candle_time"], "2026-12-17T08:00:00Z", "Cursor must NOT advance on error")
                self.assertEqual(cur["last_status"], "FETCH_ERROR")
                kept = db.get_symbol_state("BINANCE:KEEPUSDT.P")
                self.assertEqual(kept["current_grade"], "S", "Fetch error must NEVER erase existing S signal")

            # 4. Market calendar: TW holiday, US weekend, US DST summer vs winter!
            self.assertFalse(is_trading_day("TW", datetime(2026, 2, 17).date()))  # Lunar New Year
            self.assertFalse(is_trading_day("US", datetime(2026, 12, 25).date()))  # Christmas
            # US Summer EDT (UTC-4): 16:00 EDT == 20:00 UTC
            summer_dt = datetime(2026, 7, 15, 20, 5, tzinfo=TZ_UTC)
            self.assertFalse(is_market_open("US", summer_dt))
            self.assertEqual(expected_latest_closed_candle("US", "1D", summer_dt), datetime(2026, 7, 15, 20, 0, tzinfo=TZ_UTC))
            # US Winter EST (UTC-5): 16:00 EST == 21:00 UTC
            winter_dt = datetime(2026, 12, 17, 21, 5, tzinfo=TZ_UTC)
            self.assertFalse(is_market_open("US", winter_dt))
            self.assertEqual(expected_latest_closed_candle("US", "1D", winter_dt), datetime(2026, 12, 17, 21, 0, tzinfo=TZ_UTC))

    def test_11_real_observation_import_and_sqlite_backup_rollback(self):
        """Criterion #11: Real observation.json import preserves legacy no-meta caution, plus backup/rollback integrity."""
        obs_path = ROOT.parent / "observation.json"
        self.assertTrue(obs_path.exists())
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "real.sqlite"
            bak_path = Path(tmp) / "real.sqlite.bak"
            export_path = Path(tmp) / "scanner-events.json"

            summary = import_observation_file(obs_path, db_path, export_path)
            self.assertGreaterEqual(summary["total_entries"], 782)
            self.assertGreaterEqual(summary["unique_symbols"], 152)
            self.assertGreaterEqual(summary["known_meta_entries"], 703)
            self.assertEqual(summary["legacy_no_meta_entries"], 79)

            exported = json.loads(export_path.read_text(encoding="utf-8"))
            # Verify legacy-only symbols have NO fabricated grade!
            legacy_states = [s for s in exported["symbolStates"].values() if s["data_quality"] == "LEGACY_NO_META_APPEARANCE"]
            self.assertGreater(len(legacy_states), 0)
            for ls in legacy_states:
                self.assertIsNone(ls["current_grade"], "Legacy record without symbolMeta MUST NOT fabricate a grade")

            # Backup & rollback verification
            with ScannerDB(db_path) as db:
                orig_count = db.conn.execute("SELECT COUNT(*) FROM signal_events").fetchone()[0]
                db.backup_to(bak_path)
                db.conn.execute("DELETE FROM signal_events")
                db.conn.commit()
                self.assertEqual(db.conn.execute("SELECT COUNT(*) FROM signal_events").fetchone()[0], 0)

            ScannerDB.restore_from(bak_path, db_path)
            with ScannerDB(db_path) as db:
                self.assertEqual(db.conn.execute("SELECT COUNT(*) FROM signal_events").fetchone()[0], orig_count)


if __name__ == "__main__":
    unittest.main(verbosity=2)
