-- RS Scanner v2.0 — Cloudflare D1 Schema (Scheme B: Serverless / Cloudflare Workers Cron)
-- Note: D1 uses SQLite syntax without PRAGMA journal_mode statements (managed by D1).
-- Apply via: wrangler d1 execute rs-scanner-v2 --file=./sql/schema_d1.sql

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL,
  description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scan_runs (
  run_id TEXT PRIMARY KEY,
  run_type TEXT NOT NULL CHECK (run_type IN ('scheduled', 'catchup', 'import_observation', 'manual')),
  market_scope TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed')),
  symbols_total INTEGER NOT NULL DEFAULT 0,
  symbols_succeeded INTEGER NOT NULL DEFAULT 0,
  symbols_failed INTEGER NOT NULL DEFAULT 0,
  events_created INTEGER NOT NULL DEFAULT 0,
  events_updated INTEGER NOT NULL DEFAULT 0,
  rule_version TEXT NOT NULL,
  error_summary TEXT,
  metadata_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_scan_runs_started ON scan_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS scan_history (
  history_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  candle_close_time TEXT NOT NULL,
  scan_time TEXT NOT NULL,
  grade TEXT,
  previous_grade TEXT,
  breakout_time TEXT,
  low_pattern TEXT,
  spread_pct REAL,
  dist_ma60_pct REAL,
  volume_ratio_prev REAL,
  volume_ratio_20avg REAL,
  prior_high REAL,
  base_low REAL,
  ohlcv_ref_json TEXT,
  features_json TEXT,
  data_quality TEXT NOT NULL DEFAULT 'LIVE_CANDLE',
  rule_version TEXT NOT NULL,
  UNIQUE (market, instrument_id, timeframe, candle_close_time, rule_version)
);

CREATE INDEX IF NOT EXISTS idx_scan_history_symbol_time ON scan_history (instrument_id, candle_close_time DESC);

CREATE TABLE IF NOT EXISTS symbol_state (
  instrument_id TEXT PRIMARY KEY,
  market TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  high_tf TEXT NOT NULL,
  low_tf TEXT NOT NULL,
  current_setup_id TEXT NOT NULL,
  current_grade TEXT,
  previous_grade TEXT,
  phase TEXT NOT NULL,
  validity_status TEXT NOT NULL DEFAULT 'ACTIVE',
  first_seen_at TEXT NOT NULL,
  first_breakout_at TEXT,
  last_event_id TEXT,
  last_event_type TEXT,
  last_event_time TEXT,
  last_scan_time TEXT NOT NULL,
  last_data_time TEXT,
  seen_count INTEGER NOT NULL DEFAULT 1,
  low_pattern TEXT,
  spread_pct REAL,
  dist_ma60_pct REAL,
  reason_summary TEXT,
  meta_json TEXT,
  tv_link TEXT,
  data_quality TEXT NOT NULL DEFAULT 'KNOWN_META_SAMPLE',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_symbol_state_market_phase ON symbol_state (market, phase, last_event_time DESC);

CREATE TABLE IF NOT EXISTS signal_events (
  event_id TEXT PRIMARY KEY,
  setup_id TEXT NOT NULL,
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  event_type TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  event_time TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  backfilled INTEGER NOT NULL DEFAULT 0,
  prev_grade TEXT,
  curr_grade TEXT,
  reason TEXT NOT NULL,
  radar_bucket TEXT NOT NULL,
  priority_score INTEGER NOT NULL DEFAULT 50,
  validity_status TEXT NOT NULL,
  data_quality TEXT NOT NULL DEFAULT 'KNOWN_META_SAMPLE',
  rule_version TEXT NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  payload_json TEXT,
  UNIQUE (market, instrument_id, setup_id, timeframe, event_type, event_time)
);

CREATE INDEX IF NOT EXISTS idx_signal_events_symbol_time ON signal_events (instrument_id, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_signal_events_bucket ON signal_events (radar_bucket, validity_status, priority_score DESC, event_time DESC);

CREATE TABLE IF NOT EXISTS scan_cursor (
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  last_closed_candle_time TEXT NOT NULL,
  last_run_id TEXT,
  last_status TEXT NOT NULL DEFAULT 'OK',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (market, instrument_id, timeframe)
);

CREATE TABLE IF NOT EXISTS candles (
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  open_time_ms INTEGER NOT NULL,
  close_time_ms INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  quote_volume REAL NOT NULL DEFAULT 0,
  is_closed INTEGER NOT NULL DEFAULT 1,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (market, instrument_id, timeframe, open_time_ms)
);

CREATE INDEX IF NOT EXISTS idx_candles_lookup ON candles (market, instrument_id, timeframe, close_time_ms DESC);
