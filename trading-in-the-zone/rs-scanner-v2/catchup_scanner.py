#!/usr/bin/env python3
"""RS Scanner v2.0 — P1 Catch-Up Scanner (Historical Backfill & Incremental Closed-Bar Engine).

Workflow per (market, instrument_id, timeframe):
1. Read last successfully processed closed candle timestamp from scan_cursor.
2. Fetch missing closed OHLCV candles including >= 65-bar MA warmup history.
3. Replay candles strictly chronologically (zero look-ahead; unclosed bars excluded).
4. Emit deterministic events (event_id independent of scanTime) with event_time,
   detected_at, and backfilled=True/False; expired backfilled events are marked
   EXPIRED_BACKFILL so they land in historical review, not live entry alerts.
5. Atomically persist signal_events + symbol_state + scan_history + candles + scan_cursor.
   If fetching or persistence fails, scan_cursor is NOT advanced so interruption/retry
   NEVER skips unprocessed candles!
6. Export static scanner-events.json (+ paginated history pages) for GitHub Pages.
"""

from __future__ import annotations

import argparse
import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from db import ScannerDB
from event_engine import display_symbol_of, replay_candles_chronologically
from market_calendar import (
    TZ_UTC,
    candle_close_time_ms,
    expected_latest_closed_candle,
    infer_market,
    is_market_open,
    load_rules_config,
    market_timeframes,
    to_utc_iso,
)

DEFAULT_STOCK_PROXY = "https://rs-stock-proxy.wyverner2005.workers.dev"

CandleFetcher = Callable[[str, str, str, int], List[Dict[str, Any]]]


class FetchError(Exception):
    """Raised when market data API fails (never treated as signal disappearance)."""


def default_candle_fetcher(
    market: str,
    instrument_id: str,
    timeframe: str,
    limit: int = 200,
    stock_proxy_url: str = DEFAULT_STOCK_PROXY,
    timeout: float = 15.0,
) -> List[Dict[str, Any]]:
    """Fetch OHLCV candles from Binance (Crypto) or Cloudflare Stock Proxy (TW/US)."""
    tf = timeframe.lower()
    disp = display_symbol_of(instrument_id)

    if market == "CRYPTO":
        api_sym = disp[:-2] if disp.endswith(".P") else disp
        urls = [
            f"https://fapi.binance.com/fapi/v1/klines?symbol={urllib.parse.quote(api_sym)}&interval={tf}&limit={limit}",
            f"https://api.binance.com/api/v3/klines?symbol={urllib.parse.quote(api_sym)}&interval={tf}&limit={limit}",
        ]
        last_err = None
        for url in urls:
            req = urllib.request.Request(url, headers={"User-Agent": "RS-Scanner-v2/2.0"})
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                if isinstance(raw, list) and raw:
                    out = []
                    for k in raw:
                        open_ms = int(k[0])
                        # Binance k[6] is closeTime ms (inclusive, +1 gives exact next boundary)
                        close_ms = int(k[6]) + 1 if len(k) > 6 else candle_close_time_ms("CRYPTO", timeframe, open_ms)
                        out.append({
                            "time": open_ms,
                            "closeTime": close_ms,
                            "open": float(k[1]),
                            "high": float(k[2]),
                            "low": float(k[3]),
                            "close": float(k[4]),
                            "volume": float(k[5]),
                            "quoteVolume": float(k[7]) if len(k) > 7 else float(k[4]) * float(k[5]),
                        })
                    return out
            except Exception as exc:
                last_err = exc
        raise FetchError(f"Binance fetch failed for {instrument_id} {timeframe}: {last_err}")

    # TW / US stocks via Cloudflare Worker Proxy
    if market == "TW":
        suffix = ".TWO" if instrument_id.upper().startswith("TPEX:") else ".TW"
        yahoo_sym = f"{disp}{suffix}"
    else:
        yahoo_sym = disp.replace(".", "-")

    url = f"{stock_proxy_url.rstrip('/')}/?symbol={urllib.parse.quote(yahoo_sym)}&interval={urllib.parse.quote(tf)}"
    req = urllib.request.Request(url, headers={"User-Agent": "RS-Scanner-v2/2.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        raise FetchError(f"Stock proxy fetch failed for {instrument_id} {timeframe}: {exc}") from exc

    if not isinstance(data, dict) or not data.get("ok") or not isinstance(data.get("candles"), list):
        raise FetchError(f"Stock proxy error for {instrument_id} {timeframe}: {data.get('error') if isinstance(data, dict) else 'invalid payload'}")

    out = []
    for c in data["candles"]:
        open_ms = int(c["time"])
        close_ms = int(c.get("closeTime") or candle_close_time_ms(market, timeframe, open_ms))
        out.append({
            "time": open_ms,
            "closeTime": close_ms,
            "open": float(c["open"]),
            "high": float(c["high"]),
            "low": float(c["low"]),
            "close": float(c["close"]),
            "volume": float(c.get("volume") or 0.0),
            "quoteVolume": float(c.get("quoteVolume") or (float(c["close"]) * float(c.get("volume") or 0.0))),
        })
    return out


def run_catchup_scan(
    db_path: str | Path,
    targets: List[Tuple[str, str]],
    fetcher: Optional[CandleFetcher] = None,
    now_utc: Optional[datetime] = None,
    backfilled: bool = True,
    save_candles: bool = True,
    export_json_path: Optional[str | Path] = None,
    rules_path: Optional[Path] = None,
    limit: int = 200,
    fail_after_count: Optional[int] = None,  # Hook for testing mid-run crash recovery
) -> Dict[str, Any]:
    """Execute a catch-up scan over [(market, instrument_id), ...].

    Each target evaluates both its high_tf and low_tf (Crypto: 4H+30M, TW/US: 1D+1H).
    Cursor commits atomically per (instrument_id, timeframe) so mid-run crashes resume cleanly.
    """
    cfg = load_rules_config(rules_path)
    rule_version = cfg.get("ruleVersion", "rs_v2.0.0")
    now_dt = (now_utc or datetime.now(TZ_UTC)).astimezone(TZ_UTC)
    fetch_fn = fetcher or (lambda m, s, tf, lim: default_candle_fetcher(m, s, tf, lim))

    run_id = f"catchup_{now_dt.strftime('%Y%m%dT%H%M%SZ')}"
    markets_seen = sorted({m.upper() for m, _ in targets}) or ["ALL"]

    succeeded = 0
    failed = 0
    skipped_up_to_date = 0
    insufficient = 0
    events_created = 0
    events_updated = 0
    errors: List[str] = []
    processed_units = 0

    with ScannerDB(db_path) as db:
        db.start_run(
            run_id=run_id,
            run_type="catchup",
            market_scope=",".join(markets_seen),
            rule_version=rule_version,
            metadata={"targets": len(targets), "backfilled": backfilled},
        )

        interrupted = False
        try:
            for market_raw, inst_raw in targets:
                market = market_raw.upper()
                inst_id = inst_raw.strip().upper()
                high_tf, low_tf = market_timeframes(market)

                for tf in (high_tf, low_tf):
                    if fail_after_count is not None and processed_units >= fail_after_count:
                        interrupted = True
                        raise RuntimeError(f"Simulated crash after {processed_units} units")

                    cursor = db.get_cursor(market, inst_id, tf)
                    cursor_iso = cursor["last_closed_candle_time"] if (cursor and cursor.get("last_closed_candle_time")) else None
                    expected_dt = expected_latest_closed_candle(market, tf, now_utc=now_dt, cfg=cfg)
                    expected_iso = to_utc_iso(expected_dt)

                    # Already caught up to latest closed bar for this market/timeframe!
                    if cursor_iso and cursor_iso >= expected_iso:
                        skipped_up_to_date += 1
                        processed_units += 1
                        continue

                    try:
                        candles = fetch_fn(market, inst_id, tf, limit)
                    except Exception as exc:
                        failed += 1
                        err_msg = str(exc)
                        errors.append(f"{inst_id} {tf}: {err_msg}")
                        # Do NOT advance cursor; preserve existing symbol_state (never treat error as signal loss)
                        db.record_cursor_failure(market, inst_id, tf, run_id, "FETCH_ERROR", err_msg)
                        processed_units += 1
                        continue

                    existing_state = db.get_symbol_state(inst_id)
                    replay = replay_candles_chronologically(
                        market=market,
                        instrument_id=inst_id,
                        timeframe=tf,
                        candles=candles,
                        cursor_close_iso=cursor_iso,
                        existing_state=existing_state,
                        now_utc=now_dt,
                        backfilled=backfilled,
                        ma_type=cfg.get("indicators", {}).get("maTypeDefault", "SMA"),
                        cfg=cfg,
                    )

                    if replay["status"] == "INSUFFICIENT_DATA":
                        insufficient += 1
                        db.record_cursor_failure(market, inst_id, tf, run_id, "INSUFFICIENT_DATA", replay.get("reason", "insufficient candles"))
                        processed_units += 1
                        continue

                    last_closed_iso = replay["last_closed_candle_time"]
                    candles_payload = None
                    if save_candles and candles:
                        candles_payload = [
                            {**c, "market": market, "instrument_id": inst_id, "timeframe": tf}
                            for c in candles
                            if c.get("closeTime") and to_utc_iso(datetime.fromtimestamp(c["closeTime"] / 1000.0, tz=TZ_UTC)) <= last_closed_iso
                        ]

                    # Atomic commit: events + state + history + candles + cursor
                    c_cnt, u_cnt = db.persist_symbol_batch(
                        run_id=run_id,
                        events=replay["events"],
                        symbol_state=replay["updated_state"],
                        history_rows=replay["history_rows"],
                        cursor_update=(market, inst_id, tf, last_closed_iso, "OK"),
                        candles_to_save=candles_payload,
                    )
                    events_created += c_cnt
                    events_updated += u_cnt
                    succeeded += 1
                    processed_units += 1
        except RuntimeError as exc:
            errors.append(str(exc))
            db.finish_run(
                run_id=run_id,
                status="partial" if succeeded > 0 else "failed",
                symbols_total=len(targets) * 2,
                symbols_succeeded=succeeded,
                symbols_failed=failed + 1,
                events_created=events_created,
                events_updated=events_updated,
                error_summary="; ".join(errors[:5]),
            )
            return {
                "run_id": run_id,
                "interrupted": interrupted,
                "succeeded": succeeded,
                "failed": failed,
                "skipped_up_to_date": skipped_up_to_date,
                "insufficient": insufficient,
                "events_created": events_created,
                "events_updated": events_updated,
                "errors": errors,
            }

        status = "success" if failed == 0 else ("partial" if succeeded > 0 else "failed")
        db.finish_run(
            run_id=run_id,
            status=status,
            symbols_total=len(targets) * 2,
            symbols_succeeded=succeeded,
            symbols_failed=failed,
            events_created=events_created,
            events_updated=events_updated,
            error_summary="; ".join(errors[:5]) if errors else None,
        )

        if export_json_path:
            db.export_scanner_events_json(
                out_path=export_json_path,
                latest_limit=int(cfg.get("export", {}).get("latestEventsLimit", 200)),
                history_page_size=int(cfg.get("export", {}).get("historyPageSize", 250)),
                extra_scan_health={
                    "marketSessions": {
                        mkt: {
                            "open": is_market_open(mkt, now_utc=now_dt, cfg=cfg),
                            "expectedLatestHighBar": to_utc_iso(expected_latest_closed_candle(mkt, market_timeframes(mkt)[0], now_dt, cfg)),
                            "expectedLatestLowBar": to_utc_iso(expected_latest_closed_candle(mkt, market_timeframes(mkt)[1], now_dt, cfg)),
                        }
                        for mkt in ("CRYPTO", "TW", "US")
                    }
                },
            )

    return {
        "run_id": run_id,
        "interrupted": False,
        "succeeded": succeeded,
        "failed": failed,
        "skipped_up_to_date": skipped_up_to_date,
        "insufficient": insufficient,
        "events_created": events_created,
        "events_updated": events_updated,
        "errors": errors,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run RS Scanner v2.0 Catch-up Scan")
    parser.add_argument("--db", required=True, help="SQLite DB path")
    parser.add_argument("--symbols", nargs="+", required=True, help="Instrument IDs e.g. BINANCE:BTCUSDT.P TWSE:2330 NASDAQ:NVDA")
    parser.add_argument("--export", default=None, help="Output scanner-events.json path")
    parser.add_argument("--live", action="store_true", help="Mark events as live instead of backfilled")
    args = parser.parse_args()

    targets = [(infer_market(s), s) for s in args.symbols]
    res = run_catchup_scan(
        db_path=args.db,
        targets=targets,
        backfilled=not args.live,
        export_json_path=args.export,
    )
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
