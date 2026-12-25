"""RS Scanner V2.4 — AI Hub Sync & GPT Sol Token Optimization Tests."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import ai_hub_sync as sync


def test_cross_category_dedup_and_ordinary_rs_suppression():
    # 1. Same instrument arriving from both upgrade_breakout and rs_filter -> only 1 submitted (upgrade_breakout wins)
    incoming = [
        {
            "instrument_id": "BINANCE:SOLUSDT.P",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "PERPETUAL",
            "event_id": "evt_rs_1",
            "setup_id": "stp_1",
            "pattern_type": "EARLY_RS_IMPROVER",
            "primary_scan_zone": "rs_filter",
            "grade": "B",
            "data_as_of": "2026-12-25T08:00:00Z",
            "metrics_snapshot": {"rs_4h": 88},
        },
        {
            "instrument_id": "BINANCE:SOLUSDT.P",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "PERPETUAL",
            "event_id": "evt_bo_1",
            "setup_id": "stp_1",
            "pattern_type": "BASE_BREAKOUT",
            "primary_scan_zone": "upgrade_breakout",
            "grade": "A",
            "data_as_of": "2026-12-25T08:00:00Z",
            "metrics_snapshot": {"rs_4h": 88},
        },
        # Spot BTCUSDT vs Perpetual BTCUSDT.P must NOT be merged
        {
            "instrument_id": "BINANCE:BTCUSDT",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "SPOT",
            "event_id": "evt_btc_spot",
            "setup_id": "stp_btc_s",
            "pattern_type": "BASE_BREAKOUT",
            "primary_scan_zone": "upgrade_breakout",
            "grade": "A",
            "data_as_of": "2026-12-25T08:00:00Z",
            "metrics_snapshot": {"rs_4h": 90},
        },
        {
            "instrument_id": "BINANCE:BTCUSDT.P",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "PERPETUAL",
            "event_id": "evt_btc_perp",
            "setup_id": "stp_btc_p",
            "pattern_type": "BASE_BREAKOUT",
            "primary_scan_zone": "upgrade_breakout",
            "grade": "A",
            "data_as_of": "2026-12-25T08:00:00Z",
            "metrics_snapshot": {"rs_4h": 90},
        },
    ]

    to_review, skipped = sync.select_for_gpt_sol_review(incoming, {})
    assert len(to_review) == 3, f"Expected 3 unique instruments, got {len(to_review)}"
    sol = next(x for x in to_review if x["instrument_id"] == "BINANCE:SOLUSDT.P")
    assert sol["event_id"] == "evt_bo_1", "upgrade_breakout must win priority over rs_filter"
    assert any(s["skip_reason"] == "DUPLICATE_IN_BATCH_CROSS_CATEGORY" for s in skipped)

    # 2. Already reviewed item with ordinary RS score jump (+12) must NOT be re-submitted
    prior_state = {
        sol["canonical_key"]: {
            "last_event_id": "evt_bo_1",
            "last_structural_key": sol["structural_dedup_key"],
            "last_pattern_type": "BASE_BREAKOUT",
            "last_setup_id": "stp_1",
            "last_review_status": "APPROVED_BY_GPT",
            "last_rs": 88,
            "last_data_as_of": "2026-12-25T08:00:00Z",
        }
    }
    rs_only_shift = [
        {
            "instrument_id": "BINANCE:SOLUSDT.P",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "PERPETUAL",
            "event_id": "evt_bo_1_rs_bump",
            "setup_id": "stp_1",
            "pattern_type": "BASE_BREAKOUT",
            "primary_scan_zone": "upgrade_breakout",
            "grade": "A",
            "data_as_of": "2026-12-25T09:00:00Z",
            "metrics_snapshot": {"rs_4h": 99},
        }
    ]
    to_review2, skipped2 = sync.select_for_gpt_sol_review(rs_only_shift, prior_state)
    assert len(to_review2) == 0, "Ordinary RS change must NOT re-trigger GPT Sol"
    assert skipped2[0]["skip_reason"] == "UNCHANGED_STRUCTURAL_EVENT"

    # 3. Genuine new structural event (new pattern / new setup) DOES enter GPT Sol review
    genuine_new = [
        {
            "instrument_id": "BINANCE:SOLUSDT.P",
            "market": "CRYPTO",
            "exchange": "BINANCE",
            "contract_type": "PERPETUAL",
            "event_id": "evt_sol_retest_2",
            "setup_id": "stp_1",
            "pattern_type": "BREAKOUT_RETEST",
            "primary_scan_zone": "upgrade_breakout",
            "grade": "S",
            "data_as_of": "2026-12-25T10:00:00Z",
            "metrics_snapshot": {"rs_4h": 95},
        }
    ]
    to_review3, _ = sync.select_for_gpt_sol_review(genuine_new, prior_state)
    assert len(to_review3) == 1 and to_review3[0]["gpt_trigger_reason"] == "NEW_STRUCTURAL_EVENT"

    # 4. Data Freshness Gate exemption (scoring_rules_v2_1.json): PENDING_RAW_CANDLES with fresher data_as_of MUST recheck
    pending_prior = {
        "TW::TWSE::EQUITY::2330": {
            "last_event_id": "evt_2330_1",
            "last_pattern_type": "BASE_BREAKOUT",
            "last_review_status": "PENDING_RAW_CANDLES",
            "last_data_as_of": "2026-12-25T05:00:00Z",
        }
    }
    fresh_retry = [
        {
            "instrument_id": "TWSE:2330",
            "market": "TW",
            "exchange": "TWSE",
            "contract_type": "EQUITY",
            "event_id": "evt_2330_1",
            "pattern_type": "BASE_BREAKOUT",
            "data_as_of": "2026-12-25T06:00:00Z",
        }
    ]
    to_review4, _ = sync.select_for_gpt_sol_review(fresh_retry, pending_prior)
    assert len(to_review4) == 1 and to_review4[0]["gpt_trigger_reason"] == "FRESHNESS_GATE_RECHECK"
    print("  PASS  All V2.4 AI Hub Sync & GPT Sol Token Optimization tests passed!")


if __name__ == "__main__":
    test_cross_category_dedup_and_ordinary_rs_suppression()
