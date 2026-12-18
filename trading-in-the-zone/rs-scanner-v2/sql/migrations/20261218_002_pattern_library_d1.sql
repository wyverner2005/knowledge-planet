-- RS Scanner V2.2 — Incremental Cloudflare D1 Migration: Precursor Pattern Library
-- Apply via: wrangler d1 execute rs-scanner-v2 --file=./sql/migrations/20261218_002_pattern_library_d1.sql

CREATE TABLE IF NOT EXISTS pattern_cases (
  case_id TEXT PRIMARY KEY,
  instrument_id TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  market TEXT NOT NULL,
  setup_id TEXT NOT NULL,
  high_tf TEXT NOT NULL,
  low_tf TEXT NOT NULL,
  pattern_tags_json TEXT NOT NULL DEFAULT '[]',
  taxonomy_version TEXT NOT NULL DEFAULT '2.2.0',
  source_event_id TEXT,
  first_detected_at TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  data_quality TEXT NOT NULL DEFAULT 'ORIGINAL_SCAN',
  is_sample_data INTEGER NOT NULL DEFAULT 0,
  is_control_sample INTEGER NOT NULL DEFAULT 0,
  research_status TEXT NOT NULL DEFAULT 'NEW',
  outcome_status TEXT NOT NULL DEFAULT 'PENDING',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (market, instrument_id, setup_id)
);

CREATE INDEX IF NOT EXISTS idx_pattern_cases_outcome ON pattern_cases (outcome_status, market, first_detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_pattern_cases_symbol ON pattern_cases (instrument_id, first_detected_at DESC);

CREATE TABLE IF NOT EXISTS pattern_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  as_of_time TEXT NOT NULL,
  high_tf_candle_ref TEXT,
  low_tf_candle_ref TEXT,
  original_grade TEXT,
  previous_grade TEXT,
  key_levels_json TEXT NOT NULL DEFAULT '{}',
  features_json TEXT NOT NULL DEFAULT '{}',
  data_source TEXT NOT NULL,
  snapshot_type TEXT NOT NULL DEFAULT 'PRECURSOR',
  snapshot_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (case_id, stage)
);

CREATE INDEX IF NOT EXISTS idx_pattern_snapshots_case ON pattern_snapshots (case_id, as_of_time ASC);

CREATE TABLE IF NOT EXISTS pattern_case_candles (
  case_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  exchange_source TEXT NOT NULL,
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

CREATE TABLE IF NOT EXISTS pattern_outcomes (
  case_id TEXT NOT NULL,
  evaluation_rule_version TEXT NOT NULL,
  evaluation_start_time TEXT NOT NULL,
  evaluation_end_time TEXT,
  outcome_status TEXT NOT NULL,
  structure_confirmed INTEGER NOT NULL DEFAULT 0,
  structure_invalidated INTEGER NOT NULL DEFAULT 0,
  mfe REAL,
  mae REAL,
  time_to_confirmation INTEGER,
  time_to_invalidation INTEGER,
  outcome_metrics_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (case_id, evaluation_rule_version)
);

CREATE TABLE IF NOT EXISTS pattern_analyses (
  analysis_id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  snapshot_id TEXT,
  analyst TEXT NOT NULL,
  model_version TEXT NOT NULL DEFAULT 'deterministic',
  rule_version TEXT NOT NULL,
  key_levels_json TEXT NOT NULL DEFAULT '{}',
  pattern_features_json TEXT NOT NULL DEFAULT '{}',
  reasoning_summary TEXT NOT NULL DEFAULT '',
  confidence REAL,
  prompt_version TEXT NOT NULL DEFAULT 'none',
  token_usage TEXT NOT NULL DEFAULT '{"input_tokens":0,"output_tokens":0,"total_tokens":0}',
  status TEXT NOT NULL DEFAULT 'OK',
  created_at TEXT NOT NULL,
  UNIQUE (case_id, snapshot_id, analyst, model_version, rule_version, prompt_version)
);

CREATE INDEX IF NOT EXISTS idx_pattern_analyses_case ON pattern_analyses (case_id, created_at DESC);

CREATE TABLE IF NOT EXISTS human_feedback (
  feedback_id TEXT PRIMARY KEY,
  instrument_id TEXT,
  display_symbol TEXT,
  market TEXT,
  setup_id TEXT,
  event_id TEXT,
  case_id TEXT,
  feedback_at TEXT NOT NULL,
  feedback_type TEXT NOT NULL,
  user_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'web_card',
  ai_judgment TEXT,
  rule_version TEXT,
  market_context TEXT,
  is_bookmark INTEGER NOT NULL DEFAULT 0,
  research_priority INTEGER NOT NULL DEFAULT 0,
  snapshot_ref_json TEXT,
  research_status TEXT NOT NULL DEFAULT 'PENDING',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_human_feedback_case ON human_feedback (case_id, feedback_at DESC);

CREATE TABLE IF NOT EXISTS astra_quota_ledger (
  ledger_id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL,
  snapshot_id TEXT,
  model_version TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
