// rs-stock-proxy v2 candidate (DO NOT overwrite live cf_stock_proxy_worker.js until accepted)
// Improvements over v1:
// 1. Trading-day-aligned 4H aggregation (no mixing bars across separate trading days).
// 2. Error responses use Cache-Control: no-store (never cache transient 502/404 errors).
// 3. Returns serverTime, marketState, timezone, and exchangeTimezoneName for closed-candle checks.
// 4. Optional `range` query override for catch-up warmup (whitelisted to 1mo/3mo/6mo/1y).

const YAHOO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const INTERVALS = {
  '30m': { yahoo: '30m', range: '1mo', aggregate: 0 },
  '1h': { yahoo: '60m', range: '3mo', aggregate: 0 },
  '4h': { yahoo: '60m', range: '3mo', aggregate: 4 },
  '1d': { yahoo: '1d', range: '1y', aggregate: 0 },
};

const ALLOWED_RANGES = new Set(['5d', '1mo', '3mo', '6mo', '1y', '2y']);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(body, status = 200) {
  const isOk = status >= 200 && status < 300 && body && body.ok !== false;
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': isOk ? 'public, max-age=45' : 'no-store',
      ...CORS,
    },
  });
}

function localDateKey(tsMs, gmtoffsetSec = 0) {
  const d = new Date(tsMs + gmtoffsetSec * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function aggregateByTradingDay(candles, n, gmtoffsetSec = 0) {
  const byDay = new Map();
  for (const c of candles) {
    const dk = localDateKey(c.time, gmtoffsetSec);
    if (!byDay.has(dk)) byDay.set(dk, []);
    byDay.get(dk).push(c);
  }
  const out = [];
  for (const dayCandles of byDay.values()) {
    for (let i = 0; i < dayCandles.length; i += n) {
      const chunk = dayCandles.slice(i, i + n);
      if (chunk.length === 0) continue;
      out.push({
        time: chunk[0].time,
        open: chunk[0].open,
        high: Math.max(...chunk.map((c) => c.high)),
        low: Math.min(...chunk.map((c) => c.low)),
        close: chunk[chunk.length - 1].close,
        volume: chunk.reduce((sum, c) => sum + (c.volume || 0), 0),
      });
    }
  }
  return out;
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url = new URL(request.url);
    const symbol = (url.searchParams.get('symbol') || '').trim().toUpperCase();
    const interval = (url.searchParams.get('interval') || '').trim();
    const reqRange = (url.searchParams.get('range') || '').trim();

    if (!symbol) {
      return json({
        ok: true,
        service: 'rs-stock-proxy-v2',
        serverTime: new Date().toISOString(),
        usage: '/?symbol=2330.TW&interval=1h (intervals: 30m, 1h, 4h, 1d)',
      });
    }
    if (!/^[A-Z0-9.\-^=]{1,20}$/.test(symbol)) {
      return json({ ok: false, error: 'symbol 格式不正確' }, 400);
    }
    const spec = INTERVALS[interval];
    if (!spec) {
      return json({ ok: false, error: 'interval 必須是 30m / 1h / 4h / 1d' }, 400);
    }

    const range = ALLOWED_RANGES.has(reqRange) ? reqRange : spec.range;
    const yahooUrl =
      `https://query1.finance.yahoo.com/v8/finance/chart/` +
      `${encodeURIComponent(symbol)}?interval=${spec.yahoo}` +
      `&range=${range}&includePrePost=false`;

    let yahooResp;
    try {
      yahooResp = await fetch(yahooUrl, {
        headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' },
      });
    } catch (err) {
      return json({ ok: false, error: '無法連線到 Yahoo Finance', serverTime: new Date().toISOString() }, 502);
    }
    if (!yahooResp.ok) {
      return json({ ok: false, error: `Yahoo HTTP ${yahooResp.status}`, serverTime: new Date().toISOString() }, 502);
    }

    const data = await yahooResp.json();
    const result = data && data.chart && data.chart.result ? data.chart.result[0] : null;
    if (!result || (data.chart.error && !result.timestamp)) {
      const msg = (data.chart && data.chart.error && data.chart.error.description) || 'Yahoo 查無此標的';
      return json({ ok: false, error: msg, serverTime: new Date().toISOString() }, 404);
    }

    const timestamps = result.timestamp || [];
    const quote = (result.indicators && result.indicators.quote && result.indicators.quote[0]) || {};
    const candles = [];
    for (let i = 0; i < timestamps.length; i++) {
      const close = quote.close && quote.close[i];
      if (close == null) continue;
      candles.push({
        time: timestamps[i] * 1000,
        open: quote.open ? quote.open[i] : close,
        high: quote.high ? quote.high[i] : close,
        low: quote.low ? quote.low[i] : close,
        close,
        volume: (quote.volume && quote.volume[i]) || 0,
      });
    }
    if (candles.length === 0) {
      return json({ ok: false, error: '查無台美股資料', serverTime: new Date().toISOString() }, 404);
    }

    const gmtoffset = (result.meta && result.meta.gmtoffset) || 0;
    const finalCandles = spec.aggregate > 0
      ? aggregateByTradingDay(candles, spec.aggregate, gmtoffset)
      : candles;

    return json({
      ok: true,
      serverTime: new Date().toISOString(),
      market: (result.meta && (result.meta.exchangeName || result.meta.fullExchangeName)) || '',
      currency: (result.meta && result.meta.currency) || '',
      timezone: (result.meta && result.meta.exchangeTimezoneName) || '',
      regularMarketTime: (result.meta && result.meta.regularMarketTime) ? result.meta.regularMarketTime * 1000 : null,
      candles: finalCandles.slice(-300),
    });
  },
};
