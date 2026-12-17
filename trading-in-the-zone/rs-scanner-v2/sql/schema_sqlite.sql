-- RS Scanner v2.0 — SQLite Persistence Schema (Scheme A: VPS / Local Python Host)
-- NOTE: Never commit or serve this SQLite DB as a writable database on GitHub Pages.
-- Run migrations through db.py; frontend reads static exported scanner-events.json.

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

-- 0. Migration version tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL,
  description TEXT NOT NULL
);

-- 1. Scan runs (execution batches & health audit)
CREATE TABLE IF NOT EXISTS scan_runs (
  run_id TEXT PRIMARY KEY,
  run_type TEXT NOT NULL CHECK (run_type IN ('scheduled', 'catchup', 'import_observation', 'manual')),
  market_scope TEXT NOT NULL,                  -- e.g. 'ALL', 'CRYPTO', 'TW,US'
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
CREATE INDEX IF NOT EXISTS idx_scan_runs_scope_status ON scan_runs (market_scope, status, started_at DESC);

-- 2. Scan history (point-in-time quantitative snapshots per symbol & timeframe)
CREATE TABLE IF NOT EXISTS scan_history (
  history_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES scan_runs(run_id) ON DELETE CASCADE,
  market TEXT NOT NULL,                        -- 'CRYPTO' | 'TW' | 'US'
  instrument_id TEXT NOT NULL,                 -- canonical raw symbol e.g. 'BINANCE:SAPIENUSDT.P', 'TWSE:1476'
  display_symbol TEXT NOT NULL,                -- e.g. 'SAPIENUSDT.P', '1476'
  timeframe TEXT NOT NULL,                     -- '4H' | '30M' | '1D' | '1H'
  candle_close_time TEXT NOT NULL,             -- ISO8601 UTC/TZ of evaluated closed candle
  scan_time TEXT NOT NULL,
  grade TEXT,                                  -- 'S' | 'A' | 'B' | 'C' | 'D' | NULL (legacy)
  previous_grade TEXT,
  breakout_time TEXT,
  low_pattern TEXT,
  spread_pct REAL,
  dist_ma60_pct REAL,
  volume_ratio_prev REAL,
  volume_ratio_20avg REAL,
  prior_high REAL,
  base_low REAL,
  ohlcv_ref_json TEXT,                         -- {open, high, low, close, volume, ma30, ma45, ma60}
  features_json TEXT,                          -- {lowFeatures, confirmation, waiting, keyLevel, sources}
  data_quality TEXT NOT NULL DEFAULT 'LIVE_CANDLE', -- 'LIVE_CANDLE' | 'KNOWN_META_SAMPLE' | 'LEGACY_NO_META_APPEARANCE' | 'INSUFFICIENT_DATA' | 'FETCH_ERROR'
  rule_version TEXT NOT NULL,
  UNIQUE (market, instrument_id, timeframe, candle_close_time, rule_version)
);

CREATE INDEX IF NOT EXISTS idx_scan_history_symbol_time ON scan_history (instrument_id, candle_close_time DESC);
CREATE INDEX IF NOT EXISTS idx_scan_history_run ON scan_history (run_id);

-- 3. Current symbol state (one canonical row per instrument for Radar deduplication)
CREATE TABLE IF NOT EXISTS symbol_state (
  instrument_id TEXT PRIMARY KEY,
  market TEXT NOT NULL,                        -- 'CRYPTO' | 'TW' | 'US'
  display_symbol TEXT NOT NULL,
  high_tf TEXT NOT NULL,                       -- '4H' | '1D'
  low_tf TEXT NOT NULL,                        -- '30M' | '1H'
  current_setup_id TEXT NOT NULL,
  current_grade TEXT,                          -- 'S' | 'A' | 'B' | 'C' | 'D' | NULL
  previous_grade TEXT,
  phase TEXT NOT NULL,                         -- 'EMERGING' | 'BREAKOUT' | 'UPGRADED' | 'EXTENDED' | 'INVALIDATED' | 'LEGACY' | 'DATA_UNAVAILABLE'
  validity_status TEXT NOT NULL DEFAULT 'ACTIVE', -- 'ACTIVE' | 'EXTENDED' | 'INVALIDATED' | 'EXPIRED_BACKFILL' | 'INSUFFICIENT_DATA' | 'STALE_DATA' | 'FETCH_ERROR'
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
CREATE INDEX IF NOT EXISTS idx_symbol_state_grade ON symbol_state (current_grade, last_event_time DESC);

-- 4. Signal events (event-driven immutable/idempotent ledger)
CREATE TABLE IF NOT EXISTS signal_events (
  event_id TEXT PRIMARY KEY,                   -- deterministic hash of market|instrument_id|setup_id|timeframe|event_type|candle_close_time
  setup_id TEXT NOT NULL,
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  display_symbol TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'FIRST_SEEN',
    'EARLY_SETUP',
    'HTF_BREAKOUT',
    'HTF_RETEST',
    'LTF_STRUCTURE',
    'LTF_CONFIRMATION',
    'GRADE_UPGRADE',
    'GRADE_DOWNGRADE',
    'INVALIDATED',
    'NEW_SETUP'
  )),
  timeframe TEXT NOT NULL,                     -- '4H' | '30M' | '1D' | '1H'
  event_time TEXT NOT NULL,                    -- actual market candle close time when condition became valid
  detected_at TEXT NOT NULL,                   -- system timestamp when event was discovered
  backfilled INTEGER NOT NULL DEFAULT 0,       -- 0=live/scheduled, 1=catch-up backfill
  prev_grade TEXT,
  curr_grade TEXT,
  reason TEXT NOT NULL,
  radar_bucket TEXT NOT NULL CHECK (radar_bucket IN (
    'emerging', 'breakout', 'upgrade', 'backfill', 'archive'
  )),
  priority_score INTEGER NOT NULL DEFAULT 50,
  validity_status TEXT NOT NULL CHECK (validity_status IN (
    'ACTIVE', 'EXTENDED', 'INVALIDATED', 'EXPIRED_BACKFILL', 'INSUFFICIENT_DATA', 'STALE_DATA', 'FETCH_ERROR'
  )),
  data_quality TEXT NOT NULL DEFAULT 'KNOWN_META_SAMPLE',
  rule_version TEXT NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  last_seen_at TEXT NOT NULL,
  payload_json TEXT,
  UNIQUE (market, instrument_id, setup_id, timeframe, event_type, event_time)
);

CREATE INDEX IF NOT EXISTS idx_signal_events_symbol_time ON signal_events (instrument_id, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_signal_events_bucket_priority ON signal_events (radar_bucket, validity_status, priority_score DESC, event_time DESC);
CREATE INDEX IF NOT EXISTS idx_signal_events_detected ON signal_events (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_signal_events_backfilled ON signal_events (backfilled, event_time DESC);

-- 5. Scan cursor (checkpoint per market/symbol/timeframe; updated ONLY after successful persistence)
CREATE TABLE IF NOT EXISTS scan_cursor (
  market TEXT NOT NULL,
  instrument_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  last_closed_candle_time TEXT NOT NULL,       -- ISO8601 UTC timestamp of last successfully processed closed bar
  last_run_id TEXT REFERENCES scan_runs(run_id),
  last_status TEXT NOT NULL DEFAULT 'OK',      -- 'OK' | 'INSUFFICIENT_DATA' | 'FETCH_ERROR' | 'MARKET_CLOSED'
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (market, instrument_id, timeframe)
);

CREATE INDEX IF NOT EXISTS idx_scan_cursor_status ON scan_cursor (market, last_status, updated_at DESC);

-- 6. Optional raw OHLCV candles cache for deterministic replay & catch-up warmup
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
