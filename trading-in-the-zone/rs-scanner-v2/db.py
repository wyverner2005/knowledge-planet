#!/usr/bin/env python3
"""SQLite persistence layer for RS Scanner v2.0.

Features:
- Schema migration versioning (schema_migrations)
- Idempotent event upsert keyed by deterministic event_id
- Transactional cursor advancement (cursor ONLY updates after events/history/state commit!)
- Online backup via sqlite3.backup + restore helper
- Static JSON exporter for GitHub Pages (scanner-events.json latest effective working set only;
  no history pagination -- Chen 2027-01-02: old/expired/deleted payload is not retained)
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from market_calendar import TZ_UTC, to_utc_iso

SCHEMA_PATH = Path(__file__).resolve().parent / "sql" / "schema_sqlite.sql"
MIGRATIONS_DIR = Path(__file__).resolve().parent / "sql" / "migrations"
UPGRADE_FEED_EXPORTER = Path(__file__).resolve().parent / "export_gpt_upgrade_feed.mjs"
CURRENT_MIGRATION_VERSION = "20261217_001_init_v2"


# Latest-effective-working-set export (Chen 2027-01-02). STALE thresholds mirror
# v2_core.js getSignalStaleness: crypto 36h, TW/US 120h since last confirming scan.
STALE_THRESHOLDS_HOURS = {"CRYPTO": 36, "TW": 120, "US": 120}
INVALID_VALIDITY = {"INVALIDATED", "EXPIRED_BACKFILL"}


def write_minified_json(path: Path, payload: Dict[str, Any]) -> bool:
    """Write minified JSON (same schema/semantics, no pretty-print)."""
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    if path.exists() and path.read_text(encoding="utf-8") == text:
        return False
    path.write_text(text, encoding="utf-8")
    return True


def _parse_iso(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _effective_timeline(events: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Classification-preserving timeline: newest event + newest breakout/retest
    + newest grade upgrade (<=3). Verified card-equivalent to the full 20-entry
    timeline under v2_core.buildRadarCards; older history payload is dropped."""
    chosen: List[Dict[str, Any]] = []
    predicates = (
        lambda e: True,
        lambda e: e["event_type"] in ("HTF_BREAKOUT", "HTF_RETEST"),
        lambda e: e["event_type"] == "GRADE_UPGRADE",
    )
    for pred in predicates:
        for ev in events:
            if pred(ev) and ev["event_id"] not in {c["event_id"] for c in chosen}:
                chosen.append({
                    "event_id": ev["event_id"],
                    "event_type": ev["event_type"],
                    "timeframe": ev["timeframe"],
                    "event_time": ev["event_time"],
                    "detected_at": ev["detected_at"],
                    "backfilled": ev["backfilled"],
                    "prev_grade": ev["prev_grade"],
                    "curr_grade": ev["curr_grade"],
                    "reason": ev["reason"],
                    "validity_status": ev["validity_status"],
                    "seen_count": ev["seen_count"],
                })
                break
    return sorted(chosen, key=lambda e: e["event_time"], reverse=True)



class ScannerDB:
    def __init__(self, db_path: str | Path):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(str(self.db_path))
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON;")
        self.migrate()

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "ScannerDB":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _ensure_human_feedback_v22_columns(self) -> None:
        """If Muse already created V2.1 human_feedback without V2.2 columns, add them safely."""
        cols = {
            r["name"]
            for r in self.conn.execute("PRAGMA table_info(human_feedback)").fetchall()
        }
        if not cols:
            return
        additions = [
            ("case_id", "TEXT REFERENCES pattern_cases(case_id) ON DELETE SET NULL"),
            ("is_bookmark", "INTEGER NOT NULL DEFAULT 0"),
            ("research_priority", "INTEGER NOT NULL DEFAULT 0"),
            ("snapshot_ref_json", "TEXT"),
            ("updated_at", "TEXT NOT NULL DEFAULT ''"),
        ]
        for col_name, col_def in additions:
            if col_name not in cols:
                self.conn.execute(f"ALTER TABLE human_feedback ADD COLUMN {col_name} {col_def}")

    def migrate(self) -> None:
        schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
        self.conn.executescript(schema_sql)
        now_iso = to_utc_iso(datetime.now(TZ_UTC))
        self.conn.execute(
            """
            INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
            VALUES (?, ?, ?)
            """,
            (CURRENT_MIGRATION_VERSION, now_iso, "Initial RS Scanner v2.0 schema"),
        )
        applied = {
            r["version"]
            for r in self.conn.execute("SELECT version FROM schema_migrations").fetchall()
        }
        if MIGRATIONS_DIR.exists():
            # Pre-upgrade existing V2.1 human_feedback columns before migration creates indexes on them
            self._ensure_human_feedback_v22_columns()
            for mig_file in sorted(MIGRATIONS_DIR.glob("*_sqlite.sql")):
                ver = mig_file.stem.replace("_sqlite", "")
                if ver in applied:
                    continue
                self.conn.executescript(mig_file.read_text(encoding="utf-8"))
                self._ensure_human_feedback_v22_columns()
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO schema_migrations (version, applied_at, description)
                    VALUES (?, ?, ?)
                    """,
                    (ver, now_iso, f"Incremental migration {mig_file.name}"),
                )
        self._ensure_human_feedback_v22_columns()
        self.conn.commit()

    def backup_to(self, dest_path: str | Path) -> Path:
        dest = Path(dest_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(str(dest)) as dst_conn:
            self.conn.backup(dst_conn)
        return dest

    @staticmethod
    def restore_from(backup_path: str | Path, target_db_path: str | Path) -> Path:
        src = Path(backup_path)
        dst = Path(target_db_path)
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        return dst

    # --- Scan runs ---
    def start_run(self, run_id: str, run_type: str, market_scope: str, rule_version: str, metadata: Optional[Dict[str, Any]] = None) -> None:
        now_iso = to_utc_iso(datetime.now(TZ_UTC))
        self.conn.execute(
            """
            INSERT OR REPLACE INTO scan_runs
              (run_id, run_type, market_scope, started_at, status, rule_version, metadata_json)
            VALUES (?, ?, ?, ?, 'running', ?, ?)
            """,
            (run_id, run_type, market_scope, now_iso, rule_version, json.dumps(metadata or {}, ensure_ascii=False)),
        )
        self.conn.commit()

    def finish_run(
        self,
        run_id: str,
        status: str,
        symbols_total: int,
        symbols_succeeded: int,
        symbols_failed: int,
        events_created: int,
        events_updated: int,
        error_summary: Optional[str] = None,
    ) -> None:
        now_iso = to_utc_iso(datetime.now(TZ_UTC))
        self.conn.execute(
            """
            UPDATE scan_runs
            SET finished_at = ?, status = ?, symbols_total = ?, symbols_succeeded = ?,
                symbols_failed = ?, events_created = ?, events_updated = ?, error_summary = ?
            WHERE run_id = ?
            """,
            (now_iso, status, symbols_total, symbols_succeeded, symbols_failed, events_created, events_updated, error_summary, run_id),
        )
        self.conn.commit()

    # --- Cursor ---
    def get_cursor(self, market: str, instrument_id: str, timeframe: str) -> Optional[Dict[str, Any]]:
        row = self.conn.execute(
            """
            SELECT * FROM scan_cursor
            WHERE market = ? AND instrument_id = ? AND timeframe = ?
            """,
            (market.upper(), instrument_id.upper(), timeframe.upper()),
        ).fetchone()
        return dict(row) if row else None

    def get_symbol_state(self, instrument_id: str) -> Optional[Dict[str, Any]]:
        row = self.conn.execute(
            "SELECT * FROM symbol_state WHERE instrument_id = ?",
            (instrument_id.upper(),),
        ).fetchone()
        if not row:
            return None
        d = dict(row)
        d["meta"] = json.loads(d["meta_json"]) if d.get("meta_json") else None
        return d

    def record_cursor_failure(self, market: str, instrument_id: str, timeframe: str, run_id: str, status: str, error: str) -> None:
        """Record API/data failure WITHOUT advancing last_closed_candle_time."""
        now_iso = to_utc_iso(datetime.now(TZ_UTC))
        existing = self.get_cursor(market, instrument_id, timeframe)
        if existing:
            self.conn.execute(
                """
                UPDATE scan_cursor
                SET last_run_id = ?, last_status = ?, consecutive_failures = consecutive_failures + 1,
                    last_error = ?, updated_at = ?
                WHERE market = ? AND instrument_id = ? AND timeframe = ?
                """,
                (run_id, status, error[:500], now_iso, market.upper(), instrument_id.upper(), timeframe.upper()),
            )
        else:
            # Never advance past epoch sentinel on failure
            self.conn.execute(
                """
                INSERT INTO scan_cursor
                  (market, instrument_id, timeframe, last_closed_candle_time, last_run_id, last_status, consecutive_failures, last_error, updated_at)
                VALUES (?, ?, ?, '', ?, ?, 1, ?, ?)
                """,
                (market.upper(), instrument_id.upper(), timeframe.upper(), run_id, status, error[:500], now_iso),
            )
        self.conn.commit()

    # --- Atomic persistence of symbol results + cursor ---
    def persist_symbol_batch(
        self,
        run_id: str,
        events: List[Dict[str, Any]],
        symbol_state: Optional[Dict[str, Any]],
        history_rows: List[Dict[str, Any]],
        cursor_update: Optional[Tuple[str, str, str, str, str]] = None,
        candles_to_save: Optional[List[Dict[str, Any]]] = None,
    ) -> Tuple[int, int]:
        """Atomically persist events, symbol_state, scan_history, candles, and scan_cursor.

        If anything raises inside the transaction, SQLite rolls back everything including
        scan_cursor so interrupted catch-up scans NEVER skip unprocessed candles.
        """
        created = 0
        updated = 0
        now_iso = to_utc_iso(datetime.now(TZ_UTC))

        with self.conn:
            for ev in events:
                exists = self.conn.execute(
                    "SELECT 1 FROM signal_events WHERE event_id = ?",
                    (ev["event_id"],),
                ).fetchone()
                payload_str = json.dumps(ev.get("payload") or {}, ensure_ascii=False)
                if exists:
                    self.conn.execute(
                        """
                        UPDATE signal_events
                        SET seen_count = seen_count + 1,
                            last_seen_at = ?,
                            validity_status = ?,
                            priority_score = ?,
                            payload_json = ?
                        WHERE event_id = ?
                        """,
                        (ev["detected_at"], ev["validity_status"], ev["priority_score"], payload_str, ev["event_id"]),
                    )
                    updated += 1
                else:
                    self.conn.execute(
                        """
                        INSERT INTO signal_events (
                          event_id, setup_id, market, instrument_id, display_symbol,
                          event_type, timeframe, event_time, detected_at, backfilled,
                          prev_grade, curr_grade, reason, radar_bucket, priority_score,
                          validity_status, data_quality, rule_version, seen_count, last_seen_at, payload_json
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                        """,
                        (
                            ev["event_id"], ev["setup_id"], ev["market"], ev["instrument_id"], ev["display_symbol"],
                            ev["event_type"], ev["timeframe"], ev["event_time"], ev["detected_at"], 1 if ev.get("backfilled") else 0,
                            ev.get("prev_grade"), ev.get("curr_grade"), ev["reason"], ev["radar_bucket"], ev["priority_score"],
                            ev["validity_status"], ev.get("data_quality", "KNOWN_META_SAMPLE"), ev["rule_version"],
                            ev["detected_at"], payload_str,
                        ),
                    )
                    created += 1

            for hr in history_rows:
                self.conn.execute(
                    """
                    INSERT OR REPLACE INTO scan_history (
                      run_id, market, instrument_id, display_symbol, timeframe,
                      candle_close_time, scan_time, grade, previous_grade, breakout_time,
                      low_pattern, spread_pct, dist_ma60_pct, volume_ratio_prev, volume_ratio_20avg,
                      prior_high, base_low, ohlcv_ref_json, features_json, data_quality, rule_version
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id, hr["market"], hr["instrument_id"], hr["display_symbol"], hr["timeframe"],
                        hr["candle_close_time"], hr["scan_time"], hr.get("grade"), hr.get("previous_grade"), hr.get("breakout_time"),
                        hr.get("low_pattern"), hr.get("spread_pct"), hr.get("dist_ma60_pct"), hr.get("volume_ratio_prev"),
                        hr.get("volume_ratio_20avg"), hr.get("prior_high"), hr.get("base_low"),
                        json.dumps(hr.get("ohlcv_ref") or {}, ensure_ascii=False),
                        json.dumps(hr.get("features") or {}, ensure_ascii=False),
                        hr.get("data_quality", "KNOWN_META_SAMPLE"),
                        hr["rule_version"],
                    ),
                )

            if symbol_state:
                st = symbol_state
                self.conn.execute(
                    """
                    INSERT INTO symbol_state (
                      instrument_id, market, display_symbol, high_tf, low_tf,
                      current_setup_id, current_grade, previous_grade, phase, validity_status,
                      first_seen_at, first_breakout_at, last_event_id, last_event_type, last_event_time,
                      last_scan_time, last_data_time, seen_count, low_pattern, spread_pct, dist_ma60_pct,
                      reason_summary, meta_json, tv_link, data_quality, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(instrument_id) DO UPDATE SET
                      current_setup_id = excluded.current_setup_id,
                      current_grade = excluded.current_grade,
                      previous_grade = excluded.previous_grade,
                      phase = excluded.phase,
                      validity_status = excluded.validity_status,
                      first_breakout_at = COALESCE(excluded.first_breakout_at, symbol_state.first_breakout_at),
                      last_event_id = COALESCE(excluded.last_event_id, symbol_state.last_event_id),
                      last_event_type = COALESCE(excluded.last_event_type, symbol_state.last_event_type),
                      last_event_time = COALESCE(excluded.last_event_time, symbol_state.last_event_time),
                      last_scan_time = excluded.last_scan_time,
                      last_data_time = COALESCE(excluded.last_data_time, symbol_state.last_data_time),
                      seen_count = excluded.seen_count,
                      low_pattern = COALESCE(excluded.low_pattern, symbol_state.low_pattern),
                      spread_pct = excluded.spread_pct,
                      dist_ma60_pct = excluded.dist_ma60_pct,
                      reason_summary = excluded.reason_summary,
                      meta_json = COALESCE(excluded.meta_json, symbol_state.meta_json),
                      tv_link = excluded.tv_link,
                      data_quality = excluded.data_quality,
                      updated_at = excluded.updated_at
                    """,
                    (
                        st["instrument_id"], st["market"], st["display_symbol"], st["high_tf"], st["low_tf"],
                        st["current_setup_id"], st.get("current_grade"), st.get("previous_grade"), st["phase"], st["validity_status"],
                        st["first_seen_at"], st.get("first_breakout_at"), st.get("last_event_id"), st.get("last_event_type"),
                        st.get("last_event_time"), st["last_scan_time"], st.get("last_data_time"), st.get("seen_count", 1),
                        st.get("low_pattern"), st.get("spread_pct"), st.get("dist_ma60_pct"), st.get("reason_summary"),
                        json.dumps(st["meta"], ensure_ascii=False) if st.get("meta") is not None else None,
                        st.get("tv_link"), st.get("data_quality", "KNOWN_META_SAMPLE"), now_iso,
                    ),
                )

            if candles_to_save:
                for c in candles_to_save:
                    self.conn.execute(
                        """
                        INSERT OR REPLACE INTO candles (
                          market, instrument_id, timeframe, open_time_ms, close_time_ms,
                          open, high, low, close, volume, quote_volume, is_closed, fetched_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            c["market"], c["instrument_id"], c["timeframe"], int(c["time"]), int(c["closeTime"]),
                            float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"]),
                            float(c["volume"]), float(c.get("quoteVolume") or 0.0), 1, now_iso,
                        ),
                    )

            if cursor_update:
                mkt, inst, tf, last_closed_iso, status = cursor_update
                self.conn.execute(
                    """
                    INSERT INTO scan_cursor (
                      market, instrument_id, timeframe, last_closed_candle_time,
                      last_run_id, last_status, consecutive_failures, last_error, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)
                    ON CONFLICT(market, instrument_id, timeframe) DO UPDATE SET
                      last_closed_candle_time = excluded.last_closed_candle_time,
                      last_run_id = excluded.last_run_id,
                      last_status = excluded.last_status,
                      consecutive_failures = 0,
                      last_error = NULL,
                      updated_at = excluded.updated_at
                    """,
                    (mkt.upper(), inst.upper(), tf.upper(), last_closed_iso, run_id, status, now_iso),
                )

        return created, updated

    # --- Export static JSON for GitHub Pages ---
    def export_scanner_events_json(
        self,
        out_path: str | Path,
        latest_limit: int = 200,
        history_page_size: int = 250,
        extra_scan_health: Optional[Dict[str, Any]] = None,
        observation_path: Optional[str | Path] = None,
        upgrade_feed_out_path: Optional[str | Path] = None,
        auto_export_upgrade_feed: bool = True,
        strict_same_round: bool = False,
    ) -> Dict[str, Any]:
        out = Path(out_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        now_iso = to_utc_iso(datetime.now(TZ_UTC))

        all_events_rows = self.conn.execute(
            """
            SELECT * FROM signal_events
            ORDER BY event_time DESC, priority_score DESC
            """
        ).fetchall()

        def row_to_event(r: sqlite3.Row) -> Dict[str, Any]:
            d = dict(r)
            d["backfilled"] = bool(d["backfilled"])
            d["payload"] = json.loads(d.pop("payload_json") or "{}")
            return d

        all_events = [row_to_event(r) for r in all_events_rows]
        # No history pagination (Chen 2027-01-02): remove any stale shards in
        # the export directory; the frontend never fetched them.
        history_pages: List[str] = []
        removed_history_pages = []
        for stale_page in sorted(out.parent.glob("scanner-events-history-p*.json")):
            stale_page.unlink()
            removed_history_pages.append(stale_page.name)
        export_ref = _parse_iso(now_iso) or datetime.now(timezone.utc)

        state_rows = self.conn.execute(
            """
            SELECT * FROM symbol_state
            ORDER BY last_event_time DESC
            """
        ).fetchall()
        events_by_inst: Dict[str, List[Dict[str, Any]]] = {}
        for ev in all_events:
            events_by_inst.setdefault(ev["instrument_id"], []).append(ev)

        # Latest effective working set only: drop invalidated/expired states
        # and states STALE under the frontend thresholds. The local SQLite
        # keeps the raw record; only the published payload is pruned.
        symbol_states: Dict[str, Any] = {}
        dropped = {"stale": 0, "invalidated": 0}
        for r in state_rows:
            d = dict(r)
            if d.get("validity_status") in INVALID_VALIDITY:
                dropped["invalidated"] += 1
                continue
            basis = _parse_iso(
                d.get("last_scan_time") or d.get("last_data_time")
                or d.get("last_event_time"))
            threshold = STALE_THRESHOLDS_HOURS.get(
                str(d.get("market") or "CRYPTO").upper(), 36)
            if basis and export_ref - basis > timedelta(hours=threshold):
                dropped["stale"] += 1
                continue
            meta = json.loads(d.pop("meta_json") or "null")
            d["meta"] = meta
            d["timeline"] = _effective_timeline(
                events_by_inst.get(d["instrument_id"], []))
            symbol_states[d["instrument_id"]] = d

        # latestEvents: newest events of kept symbols only, same cap and
        # ordering as before. Kept symbols beyond the cap still render from
        # symbolStates + classification-preserving timeline. This preserves
        # exact buildRadarCards zone/grade/primary-event equivalence for
        # non-STALE cards (verified against the pre-prune payload).
        latest_events = [
            ev for ev in all_events if ev["instrument_id"] in symbol_states
        ][:latest_limit]
        effective_events = latest_events

        last_run_row = self.conn.execute(
            """
            SELECT * FROM scan_runs
            WHERE status IN ('success', 'partial')
            ORDER BY finished_at DESC LIMIT 1
            """
        ).fetchone()
        last_successful_scan = dict(last_run_row) if last_run_row else None

        # Aggregate cursor & market health
        cursor_rows = self.conn.execute(
            """
            SELECT market, timeframe,
                   COUNT(*) AS total_symbols,
                   SUM(CASE WHEN last_status = 'OK' THEN 1 ELSE 0 END) AS ok_count,
                   SUM(CASE WHEN last_status != 'OK' THEN 1 ELSE 0 END) AS issue_count,
                   MAX(last_closed_candle_time) AS latest_candle
            FROM scan_cursor
            GROUP BY market, timeframe
            """
        ).fetchall()

        data_quality_counts = {
            r["data_quality"]: r["cnt"]
            for r in self.conn.execute(
                "SELECT data_quality, COUNT(*) AS cnt FROM symbol_state GROUP BY data_quality"
            ).fetchall()
        }

        upgrade_stats = {
            "totalUpgrades": sum(1 for e in effective_events if e["event_type"] == "GRADE_UPGRADE"),
            "bToSCount": sum(1 for e in effective_events if e["event_type"] == "GRADE_UPGRADE" and e.get("prev_grade") == "B" and e.get("curr_grade") == "S"),
            "cOrDToSCount": sum(1 for e in effective_events if e["event_type"] == "GRADE_UPGRADE" and e.get("prev_grade") in ("C", "D") and e.get("curr_grade") == "S"),
            "backfilledCount": sum(1 for e in effective_events if e.get("backfilled")),
            "totalUniqueSymbols": len(symbol_states),
            "totalEvents": len(effective_events),
        }

        scan_health = {
            "status": "HEALTHY",
            "cursors": [dict(r) for r in cursor_rows],
            "dataQualityBreakdown": data_quality_counts,
            "historyPages": history_pages,
            "removedHistoryPages": removed_history_pages,
            "effectiveSet": {
                "mode": "latest_effective_working_set",
                "keptSymbols": len(symbol_states),
                "keptEvents": len(effective_events),
                "droppedStale": dropped["stale"],
                "droppedInvalidated": dropped["invalidated"],
                "staleThresholdsHours": STALE_THRESHOLDS_HOURS,
            },
            "totalEventsInDb": len(all_events),
            **(extra_scan_health or {}),
        }

        payload = {
            "schemaVersion": "2.0.0",
            "generatedAt": now_iso,
            "scanHealth": scan_health,
            "lastSuccessfulScan": last_successful_scan,
            "researchSummary": upgrade_stats,
            "latestEvents": latest_events,
            "symbolStates": symbol_states,
        }
        write_minified_json(out, payload)

        if (
            auto_export_upgrade_feed
            and last_successful_scan
            and str(last_successful_scan.get("status") or "").lower() in ("success", "partial")
        ):
            # Explicit same-round observation wins over any sibling copy.
            if observation_path and Path(observation_path).exists():
                resolved_obs: Optional[Path] = Path(observation_path)
            elif (out.parent / "observation.json").exists():
                resolved_obs = out.parent / "observation.json"
            else:
                resolved_obs = None
            if strict_same_round and resolved_obs is None:
                raise RuntimeError(
                    "FAIL_CLOSED: strict-same-round requires observation.json")
            feed_out = Path(upgrade_feed_out_path) if upgrade_feed_out_path else (out.parent / "upgrade-breakout-feed.json")
            export_upgrade_breakout_feed_from_files(
                scanner_events_path=out,
                observation_path=resolved_obs,
                out_path=feed_out,
                strict_same_round=strict_same_round,
            )

        return payload


def export_upgrade_breakout_feed_from_files(
    scanner_events_path: str | Path,
    observation_path: Optional[str | Path] = None,
    out_path: Optional[str | Path] = None,
    strict_same_round: bool = False,
    timeout_sec: int = 30,
) -> Dict[str, Any]:
    """Fail-closed, zero-network same-source generator for upgrade-breakout-feed.json."""
    if not UPGRADE_FEED_EXPORTER.exists():
        raise RuntimeError(f"FAIL_CLOSED: exporter script missing at {UPGRADE_FEED_EXPORTER}")
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("FAIL_CLOSED: node executable not found on PATH for upgrade-breakout-feed export")

    ev_path = Path(scanner_events_path).resolve()
    feed_path = Path(out_path).resolve() if out_path else (ev_path.parent / "upgrade-breakout-feed.json")
    cmd = [
        node_bin,
        str(UPGRADE_FEED_EXPORTER),
        "--scanner-events",
        str(ev_path),
        "--out",
        str(feed_path),
        "--enrich-stocks",
        "0",
    ]
    if observation_path is not None and Path(observation_path).exists():
        cmd.extend(["--observation", str(Path(observation_path).resolve())])
    else:
        cmd.append("--no-observation")
    if strict_same_round:
        cmd.append("--strict-same-round")

    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec, check=False)
    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        raise RuntimeError(f"FAIL_CLOSED: upgrade-breakout-feed export failed: {err_msg}")

    return {
        "feed_path": str(feed_path),
        "stdout": proc.stdout.strip(),
    }


def verify_upgrade_breakout_feed_from_files(
    scanner_events_path: str | Path,
    observation_path: Optional[str | Path] = None,
    feed_path: Optional[str | Path] = None,
    strict_same_round: bool = True,
    timeout_sec: int = 30,
) -> Dict[str, Any]:
    """Pre-commit fail-closed gate: SHA/timestamp/count parity for the feed."""
    if not UPGRADE_FEED_EXPORTER.exists():
        raise RuntimeError(f"FAIL_CLOSED: exporter script missing at {UPGRADE_FEED_EXPORTER}")
    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("FAIL_CLOSED: node executable not found on PATH for feed verify")
    ev_path = Path(scanner_events_path).resolve()
    out_path = Path(feed_path).resolve() if feed_path else (ev_path.parent / "upgrade-breakout-feed.json")
    cmd = [node_bin, str(UPGRADE_FEED_EXPORTER), "--verify",
           "--scanner-events", str(ev_path), "--out", str(out_path),
           "--enrich-stocks", "0"]
    if observation_path is not None and Path(observation_path).exists():
        cmd.extend(["--observation", str(Path(observation_path).resolve())])
    else:
        cmd.append("--no-observation")
    if strict_same_round:
        cmd.append("--strict-same-round")
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec, check=False)
    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        raise RuntimeError(f"FAIL_CLOSED: upgrade-breakout-feed verify failed: {err_msg}")
    return {"feed_path": str(out_path), "stdout": proc.stdout.strip()}
