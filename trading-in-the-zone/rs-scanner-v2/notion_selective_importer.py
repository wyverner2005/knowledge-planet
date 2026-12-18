#!/usr/bin/env python3
"""RS Scanner V2.2 — Selective Read-Only Notion Archive Importer (Section 16).

Policy:
- NEVER modifies or deletes original Notion pages or databases.
- Operates strictly on exported JSON/CSV snapshots of archived Notion chart notes.
- Only promotes a record into quantitative `pattern_cases` when ALL 4 criteria hold:
  1. Clear symbol (`instrument_id`)
  2. Clear date & timeframe (`as_of_time`, `high_tf`, `low_tf`)
  3. Reconstructable historical candles (`reconstructable == True`)
  4. Matches current research strategy version (`strategy_compatible == True`)
- All outdated strategies or incomplete records are routed to `HISTORICAL_REFERENCE_ONLY`
  and never pollute quantitative pattern statistics.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any, Dict, List

from market_calendar import infer_market, market_timeframes, parse_iso_dt


def evaluate_notion_record(record: Dict[str, Any]) -> Dict[str, Any]:
    reasons: List[str] = []
    sym = str(record.get("instrument_id") or record.get("symbol") or "").strip().upper()
    if not sym:
        reasons.append("缺少明確標的代號")

    dt = parse_iso_dt(record.get("date") or record.get("as_of_time"))
    if dt is None:
        reasons.append("缺少明確發生日期或時間")

    tf = str(record.get("timeframe") or record.get("high_tf") or "").strip().upper()
    if tf not in ("4H", "30M", "1D", "1H"):
        reasons.append("缺少明確週期（需為 4H/30M/1D/1H）")

    if not record.get("reconstructable", False):
        reasons.append("無法重建歷史行情 K 線")

    if not record.get("strategy_compatible", False):
        reasons.append("屬於舊版已過時策略，不納入目前量化統計")

    eligible = len(reasons) == 0
    market = infer_market(sym) if sym else None
    high_tf, low_tf = market_timeframes(market) if market else (None, None)

    return {
        "eligible_for_quantitative_case": eligible,
        "classification": "QUANTITATIVE_CANDIDATE" if eligible else "HISTORICAL_REFERENCE_ONLY",
        "instrument_id": sym or None,
        "market": market,
        "high_tf": high_tf,
        "low_tf": low_tf,
        "as_of_time": dt.isoformat() if dt else None,
        "rejection_reasons": reasons,
        "title": record.get("title") or sym or "未命名紀錄",
    }


def triage_notion_export(input_path: str | Path, report_out: str | Path | None = None) -> Dict[str, Any]:
    raw = json.loads(Path(input_path).read_text(encoding="utf-8"))
    records = raw if isinstance(raw, list) else raw.get("records", [])
    candidates = []
    references = []
    for rec in records:
        res = evaluate_notion_record(rec)
        if res["eligible_for_quantitative_case"]:
            candidates.append(res)
        else:
            references.append(res)

    summary = {
        "policy": "Read-only selective triage. Original Notion database is archived and never modified or deleted.",
        "totalReviewed": len(records),
        "quantitativeCandidates": len(candidates),
        "historicalReferenceOnly": len(references),
        "candidates": candidates,
        "references": references,
    }
    if report_out:
        Path(report_out).write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Selectively triage exported Notion chart archive (read-only)")
    parser.add_argument("--input", required=True, help="Path to exported Notion JSON file")
    parser.add_argument("--out", default=None, help="Optional triage report output JSON")
    args = parser.parse_args()
    res = triage_notion_export(args.input, args.out)
    print(json.dumps({k: v for k, v in res.items() if k not in ("candidates", "references")}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
