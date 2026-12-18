#!/usr/bin/env python3
"""RS Scanner V2.2 — Optional Manual-Only Astra Deep Research Gate & Quota Manager.

Strict Low-Token Principles (Section 15):
- AUTO_CALL_ENABLED is strictly False by default: routine scans NEVER call Astra.
- Reuses cached results for identical (case_id, snapshot_id, analyst, model_version,
  rule_version, prompt_version) before spending any quota or tokens.
- Enforces configurable daily & weekly call and token budgets via `astra_quota_ledger`.
- Quota exhaustion returns status='QUOTA_EXCEEDED' gracefully and NEVER raises or
  blocks daily scanning or pattern library generation.
- Never uses AI to generate K-line charts.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta
from typing import Any, Callable, Dict, Optional

from db import ScannerDB
from market_calendar import TZ_UTC, to_utc_iso
from pattern_library import canonical_analysis_id, load_taxonomy


def get_astra_quota_status(db: ScannerDB, now_utc: Optional[datetime] = None) -> Dict[str, Any]:
    tax = load_taxonomy()
    qcfg = tax.get("astraQuota", {})
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    day_since = to_utc_iso(now_dt - timedelta(days=1))
    week_since = to_utc_iso(now_dt - timedelta(days=7))

    day_row = db.conn.execute(
        """
        SELECT COUNT(*) AS calls, COALESCE(SUM(total_tokens), 0) AS tokens
        FROM astra_quota_ledger
        WHERE status = 'OK' AND created_at >= ?
        """,
        (day_since,),
    ).fetchone()
    week_row = db.conn.execute(
        """
        SELECT COUNT(*) AS calls, COALESCE(SUM(total_tokens), 0) AS tokens
        FROM astra_quota_ledger
        WHERE status = 'OK' AND created_at >= ?
        """,
        (week_since,),
    ).fetchone()

    daily_max_calls = int(qcfg.get("dailyMaxCalls", 5))
    weekly_max_calls = int(qcfg.get("weeklyMaxCalls", 20))
    daily_max_tokens = int(qcfg.get("dailyMaxTokens", 50000))
    weekly_max_tokens = int(qcfg.get("weeklyMaxTokens", 200000))

    day_calls = int(day_row["calls"])
    week_calls = int(week_row["calls"])
    day_tokens = int(day_row["tokens"])
    week_tokens = int(week_row["tokens"])

    allowed = (
        day_calls < daily_max_calls
        and week_calls < weekly_max_calls
        and day_tokens < daily_max_tokens
        and week_tokens < weekly_max_tokens
    )
    return {
        "autoCallEnabled": bool(qcfg.get("autoCallEnabled", False)),
        "allowed": allowed,
        "daily": {"usedCalls": day_calls, "maxCalls": daily_max_calls, "usedTokens": day_tokens, "maxTokens": daily_max_tokens},
        "weekly": {"usedCalls": week_calls, "maxCalls": weekly_max_calls, "usedTokens": week_tokens, "maxTokens": weekly_max_tokens},
    }


def request_manual_astra_research(
    db: ScannerDB,
    case_id: str,
    snapshot_id: Optional[str],
    rule_version: str,
    model_version: str = "astra-deep-v1",
    prompt_version: str = "p_v2.2.0",
    llm_runner: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
    now_utc: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Manually invoke Astra on a single snapshot with strict cache reuse & quota protection.

    Never overwrites prior analyses; stores a versioned row in pattern_analyses.
    """
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    now_iso = to_utc_iso(now_dt)

    # 1. Cache lookup first (0 tokens spent!)
    cached = db.conn.execute(
        """
        SELECT * FROM pattern_analyses
        WHERE case_id = ? AND COALESCE(snapshot_id, '') = COALESCE(?, '')
          AND analyst = 'ASTRA' AND model_version = ?
          AND rule_version = ? AND prompt_version = ? AND status IN ('OK', 'CACHED')
        LIMIT 1
        """,
        (case_id, snapshot_id, model_version, rule_version, prompt_version),
    ).fetchone()
    if cached:
        d = dict(cached)
        d["key_levels"] = json.loads(d.pop("key_levels_json") or "{}")
        d["pattern_features"] = json.loads(d.pop("pattern_features_json") or "{}")
        d["token_usage"] = json.loads(d["token_usage"] or "{}")
        d["reusedFromCache"] = True
        return {"status": "CACHED", "analysis": d}

    # 2. Enforce daily/weekly quota gracefully (never blocks scanner!)
    quota = get_astra_quota_status(db, now_utc=now_dt)
    if not quota["allowed"]:
        with db.conn:
            db.conn.execute(
                """
                INSERT INTO astra_quota_ledger (case_id, snapshot_id, model_version, input_tokens, output_tokens, total_tokens, status, created_at)
                VALUES (?, ?, ?, 0, 0, 0, 'QUOTA_EXCEEDED', ?)
                """,
                (case_id, snapshot_id, model_version, now_iso),
            )
        return {"status": "QUOTA_EXCEEDED", "quota": quota, "analysis": None}

    if llm_runner is None:
        return {
            "status": "NO_RUNNER_CONFIGURED",
            "message": "Astra 為選用高階引擎，預設不自動呼叫；需於 Muse 主機手動觸發並傳入 llm_runner。",
            "quota": quota,
        }

    # 3. Execute caller-supplied runner with snapshot context strictly <= as_of_time
    snap_row = db.conn.execute("SELECT * FROM pattern_snapshots WHERE snapshot_id = ?", (snapshot_id,)).fetchone() if snapshot_id else None
    case_row = db.conn.execute("SELECT * FROM pattern_cases WHERE case_id = ?", (case_id,)).fetchone()
    context = {
        "case": dict(case_row) if case_row else {"case_id": case_id},
        "snapshot": dict(snap_row) if snap_row else None,
    }
    try:
        out = llm_runner(context)
    except Exception as exc:
        with db.conn:
            db.conn.execute(
                """
                INSERT INTO astra_quota_ledger (case_id, snapshot_id, model_version, input_tokens, output_tokens, total_tokens, status, created_at)
                VALUES (?, ?, ?, 0, 0, 0, 'FAILED', ?)
                """,
                (case_id, snapshot_id, model_version, now_iso),
            )
        return {"status": "FAILED", "error": str(exc)}

    usage = out.get("token_usage") or {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
    in_tok = int(usage.get("input_tokens") or 0)
    out_tok = int(usage.get("output_tokens") or 0)
    tot_tok = int(usage.get("total_tokens") or (in_tok + out_tok))
    anl_id = canonical_analysis_id(case_id, snapshot_id, "ASTRA", model_version, rule_version, prompt_version)

    with db.conn:
        db.conn.execute(
            """
            INSERT OR IGNORE INTO pattern_analyses (
              analysis_id, case_id, snapshot_id, analyst, model_version, rule_version,
              key_levels_json, pattern_features_json, reasoning_summary, confidence,
              prompt_version, token_usage, status, created_at
            ) VALUES (?, ?, ?, 'ASTRA', ?, ?, ?, ?, ?, ?, ?, ?, 'OK', ?)
            """,
            (
                anl_id, case_id, snapshot_id, model_version, rule_version,
                json.dumps(out.get("key_levels") or {}, ensure_ascii=False),
                json.dumps(out.get("pattern_features") or {}, ensure_ascii=False),
                str(out.get("reasoning_summary") or ""),
                out.get("confidence"),
                prompt_version,
                json.dumps({"input_tokens": in_tok, "output_tokens": out_tok, "total_tokens": tot_tok}),
                now_iso,
            ),
        )
        db.conn.execute(
            """
            INSERT INTO astra_quota_ledger (case_id, snapshot_id, model_version, input_tokens, output_tokens, total_tokens, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'OK', ?)
            """,
            (case_id, snapshot_id, model_version, in_tok, out_tok, tot_tok, now_iso),
        )
    return {"status": "OK", "analysis_id": anl_id, "token_usage": {"input_tokens": in_tok, "output_tokens": out_tok, "total_tokens": tot_tok}}
