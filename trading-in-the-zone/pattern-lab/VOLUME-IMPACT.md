# Volume Impact V1–V2

Open a private dynamic case → 突兀量研究. Tap a closed candlestick to lock a selection; 新增 T0 creates one event per timeframe/candle. Reveal future and select another bar to set T1 (close by default) and T2; enter SL explicitly. Long-side research only. Multiple events per case supported. New volume metadata travels with the existing private case bundle / Drive revision flow. It is not written to the public repository.

V2 scans the selected available native or valid crypto aggregated timeframe up to the replay cursor. A candidate triggers any of RVOL(20 median) ≥ 2.5, percentile(120 prior valid volumes, strict less-than rank) ≥ 95, robust Z(120 prior, median absolute deviation) ≥ 3.5. For stock intraday comparisons use exchange-local clock slots. Insufficient history, zero median / MAD produce null, not a fabricated value. Candidate category is a provisional deterministic interpretation of wick, prior 20-bar interval, and MA30/45/60, not a proven predictive classifier; user may override. Recent SMC event uses existing RS Market Structure engine as of T0. Auto detection never modifies RS grades or executes trades.

Outcomes use bars strictly after the marked candle. T0 uses close baseline, previous 14 true ranges for ATR. T1 uses user-specified long entry and SL. R extremum is the untruncated observed price path, not execution or realized P&L. First threshold and stop touches indicate ambiguous ordering when in the same candle. T2 closes research; otherwise current cursor is provisional. Blind replay hides outcomes and T1/T2. Cross-device sync uses existing revision conflict handling.

AI import: optional volume_events array on the existing schema. Each item uses tf (30m/1h/4h/1d), t0 (UTC millisecond candle-open time), optional t1/t2, entry, sl, category, source. Omit the array to preserve existing events; supplying it replaces the list. Never invent timestamps, prices, or missing candles. Agent JSON exports volume events only at fully revealed case end. No external data requests added.

Run node tests/volume-impact.test.cjs for regression tests.
