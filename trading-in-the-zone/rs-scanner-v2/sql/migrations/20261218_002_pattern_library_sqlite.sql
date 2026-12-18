-- RS Scanner V2.2 — Incremental SQLite Migration: Precursor Pattern Library
-- Migration version: 20261218_002_pattern_library
-- Safe incremental DDL: preserves all existing V2.0/V2.1 tables
-- (candles, scan_history, signal_events, symbol_state, scan_runs, scan_cursor).
-- NOTE: Never deploy SQLite files to GitHub Pages.

PRAGMA foreign_keys = ON;

-- 1. Pattern cases: 1 canonical case per (market, instrument_id, setup_id)
CREATE TABLE IF NOT EXISTS pattern_cases (
  case_id TEXT PRIMARY KEY,                    -- deterministic hash of market|instrument_id|setup_id
  instrument_id TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  market TEXT NOT NULL CHECK (market IN ('CRYPTO', 'TW', 'US')),
  setup_id TEXT NOT NULL,
  high_tf TEXT NOT NULL,                       -- '4H' | '1D'
  low_tf TEXT NOT NULL,                        -- '30M' | '1H'
  pattern_tags_json TEXT NOT NULL DEFAULT '[]',-- JSON array of versioned tag codes (A..K + MUSE_*)
  taxonomy_version TEXT NOT NULL DEFAULT '2.2.0',
  source_event_id TEXT,                        -- link to signal_events.event_id
  first_detected_at TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  data_quality TEXT NOT NULL DEFAULT 'ORIGINAL_SCAN', -- 'ORIGINAL_SCAN' | 'RECONSTRUCTED_HISTORY' | 'INSUFFICIENT_DATA' | 'SAMPLE_TEST_DATA'
  is_sample_data INTEGER NOT NULL DEFAULT 0,   -- 1 = explicitly labeled synthetic/test data, never masquerades as real market data
  is_control_sample INTEGER NOT NULL DEFAULT 0,-- 1 = unselected control sample to avoid survivorship bias
  research_status TEXT NOT NULL DEFAULT 'NEW' CHECK (research_status IN ('NEW', 'TRACKING', 'REVIEWED', 'ARCHIVED')),
  outcome_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (outcome_status IN (
    'PENDING', 'CONFIRMED', 'CONTINUED', 'INVALIDATED', 'NOT_CONFIRMED', 'INSUFFICIENT_DATA'
  )),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (market, instrument_id, setup_id)
);

CREATE INDEX IF NOT EXISTS idx_pattern_cases_outcome ON pattern_cases (outcome_status, market, first_detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pattern_cases_symbol ON pattern_cases (instrument_id, first_detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pattern_cases_research ON pattern_cases (research_status, updated_at DESC);

-- 2. Pattern snapshots: 4 optional core stages synced to a SINGLE as_of_time for both high_tf & low_tf
CREATE TABLE IF NOT EXISTS pattern_snapshots (
  snapshot_id TEXT PRIMARY KEY,                -- deterministic hash of case_id|stage|as_of_time|snapshot_type
  case_id TEXT NOT NULL REFERENCES pattern_cases(case_id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN (
    'STAGE_1_EMERGING', 'STAGE_2_BREAKOUT', 'STAGE_3_CONFIRMATION', 'STAGE_4_OUTCOME'
  )),
  as_of_time TEXT NOT NULL,                    -- ISO8601 UTC cutoff; BOTH high_tf & low_tf strictly <= as_of_time
  high_tf_candle_ref TEXT,                     -- JSON ref: {exchange_source, instrument_id, timeframe, last_close_ms, bar_count, warmup_bars, timezone, session, price_adjustment}
  low_tf_candle_ref TEXT,                      -- JSON ref: {exchange_source, instrument_id, timeframe, last_close_ms, bar_count, warmup_bars, timezone, session, price_adjustment}
  original_grade TEXT,                         -- 'S' | 'A' | 'B' | 'C' | 'D' | NULL
  previous_grade TEXT,
  key_levels_json TEXT NOT NULL DEFAULT '{}',  -- {consolidation_high, breakout_level, retest_support, ltf_confirm_price, invalidation_level}
  features_json TEXT NOT NULL DEFAULT '{}',    -- strictly computed from closed candles <= as_of_time
  data_source TEXT NOT NULL CHECK (data_source IN (
    'ORIGINAL_SCAN', 'RECONSTRUCTED_HISTORY', 'INSUFFICIENT_DATA', 'SAMPLE_TEST_DATA'
  )),
  snapshot_type TEXT NOT NULL DEFAULT 'PRECURSOR' CHECK (snapshot_type IN ('PRECURSOR', 'MILESTONE', 'OUTCOME')),
  snapshot_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (case_id, stage)
);

CREATE INDEX IF NOT EXISTS idx_pattern_snapshots_case ON pattern_snapshots (case_id, as_of_time ASC);

-- 2b. Permanent archived OHLCV slices per case (immune to live candles cache pruning)
CREATE TABLE IF NOT EXISTS pattern_case_candles (
  case_id TEXT NOT NULL REFERENCES pattern_cases(case_id) ON DELETE CASCADE,
  timeframe TEXT NOT NULL,                     -- '4H' | '30M' | '1D' | '1H'
  exchange_source TEXT NOT NULL,               -- e.g. 'BN-FUT' | 'BN-SPOT' | 'TWSE' | 'TPEX' | 'NASDAQ' | 'NYSE' | 'SAMPLE_SYNTHETIC'
  open_time_ms INTEGER NOT NULL,
  close_time_ms INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  quote_volume REAL NOT NULL DEFAULT 0,
  data_source TEXT NOT NULL DEFAULT 'RECONSTRUCTED_HISTORY',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  price_adjustment TEXT NOT NULL DEFAULT 'UNADJUSTED',
  archived_at TEXT NOT NULL,
  PRIMARY KEY (case_id, timeframe, open_time_ms)
);

CREATE INDEX IF NOT EXISTS idx_pattern_case_candles_lookup ON pattern_case_candles (case_id, timeframe, close_time_ms ASC);

-- 3. Pattern outcomes: versioned evaluation rules (never equates B->S alone with success)
CREATE TABLE IF NOT EXISTS pattern_outcomes (
  case_id TEXT NOT NULL REFERENCES pattern_cases(case_id) ON DELETE CASCADE,
  evaluation_rule_version TEXT NOT NULL,
  evaluation_start_time TEXT NOT NULL,
  evaluation_end_time TEXT,
  outcome_status TEXT NOT NULL CHECK (outcome_status IN (
    'PENDING', 'CONFIRMED', 'CONTINUED', 'INVALIDATED', 'NOT_CONFIRMED', 'INSUFFICIENT_DATA'
  )),
  structure_confirmed INTEGER NOT NULL DEFAULT 0,
  structure_invalidated INTEGER NOT NULL DEFAULT 0,
  mfe REAL,                                    -- Max Favorable Excursion (%)
  mae REAL,                                    -- Max Adverse Excursion (%)
  time_to_confirmation INTEGER,                -- minutes from setup detection to structural confirmation
  time_to_invalidation INTEGER,                -- minutes from setup detection to invalidation (if any)
  outcome_metrics_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (case_id, evaluation_rule_version)
);

CREATE INDEX IF NOT EXISTS idx_pattern_outcomes_status ON pattern_outcomes (outcome_status, updated_at DESC);

-- 4. Pattern analyses: multi-version research ledger (RULE_ENGINE / MUSE_ORIGINAL / MUSE_INDEPENDENT / ASTRA / USER_MANUAL)
-- Never overwrites prior analyses; caches identical (case, snapshot, analyst, model, rule, prompt) to save tokens.
CREATE TABLE IF NOT EXISTS pattern_analyses (
  analysis_id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES pattern_cases(case_id) ON DELETE CASCADE,
  snapshot_id TEXT REFERENCES pattern_snapshots(snapshot_id) ON DELETE SET NULL,
  analyst TEXT NOT NULL CHECK (analyst IN (
    'RULE_ENGINE', 'MUSE_ORIGINAL', 'MUSE_INDEPENDENT', 'ASTRA', 'USER_MANUAL'
  )),
  model_version TEXT NOT NULL DEFAULT 'deterministic',
  rule_version TEXT NOT NULL,
  key_levels_json TEXT NOT NULL DEFAULT '{}',
  pattern_features_json TEXT NOT NULL DEFAULT '{}',
  reasoning_summary TEXT NOT NULL DEFAULT '',
  confidence REAL,
  prompt_version TEXT NOT NULL DEFAULT 'none',
  token_usage TEXT NOT NULL DEFAULT '{"input_tokens":0,"output_tokens":0,"total_tokens":0}',
  status TEXT NOT NULL DEFAULT 'OK' CHECK (status IN ('OK', 'CACHED', 'QUOTA_EXCEEDED', 'FAILED')),
  created_at TEXT NOT NULL,
  UNIQUE (case_id, snapshot_id, analyst, model_version, rule_version, prompt_version)
);

CREATE INDEX IF NOT EXISTS idx_pattern_analyses_case ON pattern_analyses (case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pattern_analyses_analyst ON pattern_analyses (analyst, status, created_at DESC);

-- 5. Reuse V2.1 human_feedback (linked to pattern_cases via case_id; never overwrites AI judgment or outcome)
CREATE TABLE IF NOT EXISTS human_feedback (
  feedback_id TEXT PRIMARY KEY,
  instrument_id TEXT,
  display_symbol TEXT,
  market TEXT,
  setup_id TEXT,
  event_id TEXT,
  case_id TEXT REFERENCES pattern_cases(case_id) ON DELETE SET NULL,
  feedback_at TEXT NOT NULL,
  feedback_type TEXT NOT NULL,                 -- V2.1 types + 'PATTERN_BOOKMARK' | 'KEY_LEVEL_NOTE'
  user_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web_card',
  ai_judgment TEXT,
  rule_version TEXT,
  market_context TEXT,
  is_bookmark INTEGER NOT NULL DEFAULT 0,
  research_priority INTEGER NOT NULL DEFAULT 0,-- Human bookmark boosts research priority only, never a label
  snapshot_ref_json TEXT,
  research_status TEXT NOT NULL DEFAULT 'PENDING',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_human_feedback_case ON human_feedback (case_id, feedback_at DESC);
CREATE INDEX IF NOT EXISTS idx_human_feedback_bookmark ON human_feedback (is_bookmark, research_priority DESC);

-- 6. Optional Astra quota ledger (daily / weekly cap; never blocks daily scans)
CREATE TABLE IF NOT EXISTS astra_quota_ledger (
  ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL,
  snapshot_id TEXT,
  model_version TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('OK', 'QUOTA_EXCEEDED', 'FAILED')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_astra_quota_created ON astra_quota_ledger (created_at DESC);
