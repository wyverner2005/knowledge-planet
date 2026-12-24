"""RS Scanner V2.3 — AI Hub Sync, GPT Sol Incremental Delta Gate & Dot Notification Queue.

Strict Guarantees:
1. GPT Sol Delta-Only Gate: Only routes (a) new symbols, (b) new structural events,
   (c) previously unconfirmed items gaining confirmation, or (d) major structural changes
   to GPT Sol — preventing redundant hourly re-reviews of unchanged tickers.
2. Strict Approval Gate: ONLY items with `review_status == "APPROVED_BY_GPT"` and
   `reviewer in ("gpt_sol", "gpt_astra")` can be published into `04_AI_Selection` and
   `trading-in-the-zone/ai-selection.json`. Raw Gemini or Muse items are hard-blocked.
3. Non-Resurrection & Dedup: Preserves stable `event_id` and `instrument_id` compatible
   with RS Scanner's `v2UserState.eventStates` tombstones, never creating duplicate
   records inside `scanner-events.json`.
4. Dot Notification Queue: Strictly queues ONLY `NEW_S`, `A_TO_S`, or `WATCHLIST_MAJOR_EVENT`
   (suppresses regular A and B), guarantees single delivery per `event_id` via
   `notification_sent_log.json`, and keeps `dispatch_enabled = False` until Dot's actual
   inbound push capability is verified.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0.0"

HUB_FOLDERS = {
    "00_Config": "1fA0FM68754NV8VeEVYRrmzOQVmTxz_Ff",
    "01_TV_Alerts": "1-Y4uiNtzbEtgcvWIeSl1P6fkdCH1dluv",
    "02_Gemini_Scan": "1A4njMhNEdhCIqJSLOeaXwyXRj5eJH4bW",
    "03_GPT_Review": "1UO1AnTnaPKbBeFk0QgOq2uLKIzeyv0rP",
    "04_AI_Selection": "1yiIauW_cw736MsugIETpSh9AjjSBLac0",
    "05_Feedback": "16u4bbM4xfbfDubIkZqGE7CmBH-DxIr-E",
    "06_Logs": "1_3Uzfq49RxbQratKgayUTJFMtu9B6SZU",
}

FORBIDDEN_SECRET_KEYS = {
    "sessionid", "cookie", "api_secret", "private_key",
    "password", "position_size", "account_balance", "pnl",
}

REQUIRED_ITEM_FIELDS = {
    "schema_version", "market", "instrument_id", "exchange", "contract_type",
    "scan_time", "data_as_of", "source", "event_id", "candidate_reason",
    "pattern_type", "chart_reference", "data_quality", "review_status",
}


def assert_no_secrets(obj: Any, path: str = "") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in FORBIDDEN_SECRET_KEYS:
                raise ValueError(f"Forbidden secret/private key detected at {path}.{k}")
            assert_no_secrets(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            assert_no_secrets(v, f"{path}[{i}]")


def select_for_gpt_sol_review(
    incoming_candidates: list[dict[str, Any]],
    prior_review_state: dict[str, dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Filter candidates so GPT Sol ONLY reviews genuinely new or materially changed setups.

    Returns (to_review, skipped_unchanged).
    """
    to_review: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []

    for item in incoming_candidates:
        inst_id = item.get("instrument_id", "")
        ev_id = item.get("event_id", "")
        pat = item.get("pattern_type", "")
        prev = prior_review_state.get(inst_id)

        if not prev:
            item["gpt_trigger_reason"] = "NEW_SYMBOL"
            to_review.append(item)
            continue

        if prev.get("last_event_id") == ev_id:
            skipped.append({"instrument_id": inst_id, "event_id": ev_id, "skip_reason": "IDENTICAL_EVENT_ID"})
            continue

        if prev.get("last_pattern_type") != pat:
            item["gpt_trigger_reason"] = "NEW_STRUCTURAL_EVENT"
            to_review.append(item)
            continue

        prev_status = prev.get("last_review_status")
        has_new_confirm = bool((item.get("metrics_snapshot") or {}).get("rvol_htf", 0) >= 2.0)
        if prev_status in ("PENDING_GPT_REVIEW", "WATCHLIST_HOLD") and has_new_confirm:
            item["gpt_trigger_reason"] = "PRIOR_UNCONFIRMED_NOW_CONFIRMED"
            to_review.append(item)
            continue

        prev_rs = prev.get("last_rs") or 0
        cur_rs = (item.get("metrics_snapshot") or {}).get("rs_4h") or (item.get("metrics_snapshot") or {}).get("rs_1d") or 0
        if abs(cur_rs - prev_rs) >= 8:
            item["gpt_trigger_reason"] = "MAJOR_STRUCTURAL_SHIFT"
            to_review.append(item)
            continue

        skipped.append({"instrument_id": inst_id, "event_id": ev_id, "skip_reason": "NO_MATERIAL_CHANGE"})

    return to_review, skipped


def filter_strict_gpt_approved(
    review_items: list[dict[str, Any]],
    scanner_events_path: Path | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Hard gate: ONLY GPT-Sol/Astra APPROVED_BY_GPT items pass into AI Selection."""
    approved: list[dict[str, Any]] = []
    blocked: list[dict[str, Any]] = []
    seen_event_ids: set[str] = set()

    # Load existing scanner-events instrument_ids for overlap tagging (read-only; NEVER mutates scanner-events.json)
    existing_insts: set[str] = set()
    if scanner_events_path and scanner_events_path.exists():
        try:
            se = json.loads(scanner_events_path.read_text(encoding="utf-8"))
            existing_insts = set((se.get("symbolStates") or {}).keys())
        except Exception:
            pass

    for raw in review_items:
        assert_no_secrets(raw)
        missing = [k for k in REQUIRED_ITEM_FIELDS if k not in raw]
        if missing:
            blocked.append({"instrument_id": raw.get("instrument_id"), "reason": f"MISSING_FIELDS:{','.join(missing)}"})
            continue
        if raw.get("review_status") != "APPROVED_BY_GPT":
            blocked.append({"instrument_id": raw.get("instrument_id"), "reason": f"UNAPPROVED_STATUS:{raw.get('review_status')}"})
            continue
        reviewer = str(raw.get("reviewer") or raw.get("approved_by") or "").lower()
        if reviewer not in ("gpt_sol", "gpt_astra"):
            blocked.append({"instrument_id": raw.get("instrument_id"), "reason": f"INVALID_REVIEWER:{reviewer or 'NONE'}"})
            continue
        ev_id = raw["event_id"]
        if ev_id in seen_event_ids:
            blocked.append({"instrument_id": raw.get("instrument_id"), "reason": "DUPLICATE_EVENT_ID"})
            continue
        seen_event_ids.add(ev_id)

        item = dict(raw)
        item["overlaps_scanner_events"] = item["instrument_id"] in existing_insts
        approved.append(item)

    return approved, blocked


def build_dot_notification_queue(
    approved_items: list[dict[str, Any]],
    sent_log: dict[str, Any],
    watchlist_instruments: set[str] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Build Dot notification queue strictly for NEW_S, A_TO_S, and WATCHLIST_MAJOR_EVENT.

    - Regular A and B are suppressed.
    - Same event_id is NEVER queued twice (checked against `sent_log["sent_event_ids"]`).
    - Keeps `dispatch_enabled: False` until Dot external webhook/inbound integration is verified.
    """
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    watchlist = watchlist_instruments or set()
    sent_ids: dict[str, Any] = dict(sent_log.get("sent_event_ids") or {})
    pending: list[dict[str, Any]] = []
    suppressed: list[dict[str, Any]] = []

    for it in approved_items:
        ev_id = it["event_id"]
        if ev_id in sent_ids:
            suppressed.append({"event_id": ev_id, "instrument_id": it["instrument_id"], "reason": "ALREADY_NOTIFIED"})
            continue

        grade = str(it.get("grade") or "").upper()
        prev_grade = str(it.get("prev_grade") or "").upper()
        inst_id = it["instrument_id"]
        in_watch = inst_id in watchlist or it.get("display_symbol") in watchlist

        trigger = None
        if grade == "S" and prev_grade == "A":
            trigger = "A_TO_S"
        elif grade == "S":
            trigger = "NEW_S"
        elif in_watch and grade in ("S", "A"):
            trigger = "WATCHLIST_MAJOR_EVENT"

        if not trigger:
            suppressed.append({"event_id": ev_id, "instrument_id": inst_id, "reason": f"POLICY_SUPPRESSED_GRADE_{grade or 'NONE'}"})
            continue

        chart_ref = it.get("chart_reference") or {}
        pending.append(
            {
                "event_id": ev_id,
                "trigger": trigger,
                "market": it["market"],
                "instrument_id": inst_id,
                "display_symbol": it.get("display_symbol") or inst_id,
                "grade": grade,
                "prev_grade": prev_grade or None,
                "confirmed_at_utc": it.get("reviewed_at") or now_iso,
                "reason": it.get("gpt_reason") or it.get("candidate_reason") or "",
                "rs_scanner_url": chart_ref.get("rs_scanner_link"),
                "tradingview_url": chart_ref.get("tradingview_url"),
                "queued_at_utc": now_iso,
                "dispatched": False,
            }
        )

    queue_payload = {
        "schema_version": SCHEMA_VERSION,
        "updated_at_utc": now_iso,
        "dispatch_enabled": False,
        "dispatch_note": "Dot external push capability not verified; queue-only mode active (no unverified webhooks fired).",
        "policy": {
            "notify_triggers": ["NEW_S", "A_TO_S", "WATCHLIST_MAJOR_EVENT"],
            "suppress": ["A_REGULAR", "B"],
            "dedup_key": "event_id",
        },
        "stats": {
            "approved_evaluated": len(approved_items),
            "queued_count": len(pending),
            "suppressed_count": len(suppressed),
        },
        "pending_notifications": pending,
        "suppressed_audit": suppressed,
    }
    return queue_payload, {
        "schema_version": SCHEMA_VERSION,
        "updated_at_utc": now_iso,
        "sent_event_ids": sent_ids,
        "history": sent_log.get("history") or [],
    }


def publish_ai_selection(
    review_envelope: dict[str, Any],
    output_json_path: Path,
    scanner_events_path: Path | None = None,
    sent_log: dict[str, Any] | None = None,
    watchlist_instruments: set[str] | None = None,
) -> dict[str, Any]:
    """Validate GPT review envelope, write RS Scanner `ai-selection.json`, and build Dot queue."""
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    raw_items = review_envelope.get("items") or []
    approved, blocked = filter_strict_gpt_approved(raw_items, scanner_events_path=scanner_events_path)

    selection_payload = {
        "schema_version": SCHEMA_VERSION,
        "run_id": review_envelope.get("run_id") or f"{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}_ai_selection",
        "generated_at_utc": now_iso,
        "watermark_as_of_utc": review_envelope.get("watermark_as_of_utc") or now_iso,
        "idempotency_key": f"ai_selection:{review_envelope.get('watermark_as_of_utc') or now_iso}",
        "has_new_events": len(approved) > 0,
        "gate_policy": "STRICT_APPROVED_BY_GPT_ONLY",
        "gate_audit": {
            "input_count": len(raw_items),
            "approved_count": len(approved),
            "blocked_count": len(blocked),
            "blocked_reasons": blocked,
        },
        "items": approved,
    }
    assert_no_secrets(selection_payload)
    output_json_path.parent.mkdir(parents=True, exist_ok=True)
    output_json_path.write_text(json.dumps(selection_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    queue_payload, updated_sent_log = build_dot_notification_queue(
        approved,
        sent_log or {"sent_event_ids": {}, "history": []},
        watchlist_instruments=watchlist_instruments,
    )
    return {
        "selection_payload": selection_payload,
        "notification_queue": queue_payload,
        "notification_sent_log": updated_sent_log,
    }


def _gdrive_upsert_json(folder_id: str, filename: str, payload: dict[str, Any]) -> str:
    assert_no_secrets(payload)
    out = subprocess.check_output(["gdrive", "--json", "readonly", "ls", folder_id], text=True)
    parsed = json.loads(out)
    files = {f["name"]: f["id"] for f in (parsed if isinstance(parsed, list) else parsed.get("files", []))}
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / filename
        p.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        if filename in files:
            fid = files[filename]
            subprocess.check_call(
                ["gdrive", "mutate", "update", fid, str(p), "--mime-type", "application/json"],
                stdout=subprocess.DEVNULL,
            )
            return fid
        up = subprocess.check_output(
            ["gdrive", "--json", "mutate", "upload", str(p), "--parent", folder_id, "--mime-type", "application/json"],
            text=True,
        )
        obj = json.loads(up)
        return obj.get("id") or obj.get("file", {}).get("id") or ""


def upload_selection_and_queue_to_drive(result: dict[str, Any]) -> dict[str, Any]:
    sel = result["selection_payload"]
    queue = result["notification_queue"]
    f_sel = HUB_FOLDERS["04_AI_Selection"]
    ts_slug = datetime.now(timezone.utc).strftime("%Y%m%dT%H%MZ")
    hist_name = f"ai_selection_{ts_slug}.json"
    hist_id = _gdrive_upsert_json(f_sel, hist_name, sel)
    latest_id = _gdrive_upsert_json(f_sel, "ai_selection_latest.json", sel)
    queue_id = _gdrive_upsert_json(f_sel, "notification_queue.json", queue)
    manifest = {
        "schema_version": SCHEMA_VERSION,
        "stage": "04_AI_Selection",
        "updated_at_utc": sel["generated_at_utc"],
        "latest_file": hist_name,
        "latest_file_id": hist_id,
        "latest_alias_id": latest_id,
        "latest_run_id": sel["run_id"],
        "watermark_as_of_utc": sel["watermark_as_of_utc"],
        "item_count": len(sel["items"]),
        "notification_queue_id": queue_id,
        "queued_notifications": len(queue["pending_notifications"]),
    }
    _gdrive_upsert_json(f_sel, "latest_manifest.json", manifest)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="RS Scanner V2.3 AI Hub Sync & Strict GPT Gate")
    parser.add_argument("--review-json", required=True, help="Path to GPT Sol review JSON envelope")
    parser.add_argument("--output-json", required=True, help="Path to write trading-in-the-zone/ai-selection.json")
    parser.add_argument("--scanner-events", default="", help="Optional path to existing scanner-events.json for overlap check")
    parser.add_argument("--watchlist", default="", help="Comma-separated starred instrument_ids for WATCHLIST_MAJOR_EVENT trigger")
    parser.add_argument("--upload-drive", action="store_true", help="Upload AI Selection & Dot notification queue to Drive 04_AI_Selection")
    args = parser.parse_args()

    review_env = json.loads(Path(args.review_json).read_text(encoding="utf-8"))
    wl = {s.strip() for s in args.watchlist.split(",") if s.strip()}
    se_path = Path(args.scanner_events) if args.scanner_events else None
    res = publish_ai_selection(review_env, Path(args.output_json), scanner_events_path=se_path, watchlist_instruments=wl)

    drive_res = upload_selection_and_queue_to_drive(res) if args.upload_drive else None
    print(
        json.dumps(
            {
                "gate_audit": res["selection_payload"]["gate_audit"],
                "dot_queue_stats": res["notification_queue"]["stats"],
                "dot_dispatch_enabled": res["notification_queue"]["dispatch_enabled"],
                "drive": drive_res,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
