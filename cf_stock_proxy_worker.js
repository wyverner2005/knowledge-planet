// rs-stock-proxy — Cloudflare Worker for the RS 均線掃圖 page.
//
// The RS page (trading-in-the-zone/rs_30m_4h_1d.html) cannot call Yahoo
// Finance directly from the browser (CORS), so it asks this Worker for
// TWSE / TPEX / US stock klines instead.
//
// Contract (what the page expects):
//   GET /?symbol=2330.TW&interval=30m
//     -> { ok: true, market: "TPE", currency: "TWD",
//          candles: [{ time, open, high, low, close, volume }, ...] }
//   Errors:
//     -> { ok: false, error: "..." }
//
// Intervals the page uses: 30m, 1h, 4h, 1d.
// Yahoo has no 4h interval, so 4h bars are aggregated from 60m bars
// (every 4 consecutive hourly bars become one 4h bar).
//
// Deploy: Cloudflare Dashboard -> Workers & Pages -> Create Worker ->
// name it rs-stock-proxy -> Deploy -> Edit code -> paste this file ->
// Deploy. The page then needs the resulting
// https://rs-stock-proxy.<subdomain>.workers.dev URL pasted into its
// settings popover (⚙ -> 台美股 Proxy 網址).

const YAHOO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const INTERVALS = {
  '30m': { yahoo: '30m', range: '1mo', aggregate: 0 },
  '1h': { yahoo: '60m', range: '3mo', aggregate: 0 },
  '4h': { yahoo: '60m', range: '3mo', aggregate: 4 },
  '1d': { yahoo: '1d', range: '1y', aggregate: 0 },
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
      ...CORS,
    },
  });
}

function aggregate(candles, n) {
  const out = [];
  for (let i = 0; i < candles.length; i += n) {
    const chunk = candles.slice(i, i + n);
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

    if (!symbol) {
      return json({
        ok: true,
        service: 'rs-stock-proxy',
        usage: '/?symbol=2330.TW&interval=30m (intervals: 30m, 1h, 4h, 1d)',
      });
    }
    if (!/^[A-Z0-9.\-^=]{1,20}$/.test(symbol)) {
      return json({ ok: false, error: 'symbol 格式不正確' }, 400);
    }
    const spec = INTERVALS[interval];
    if (!spec) {
      return json(
        { ok: false, error: 'interval 必須是 30m / 1h / 4h / 1d' },
        400,
      );
    }

    const yahooUrl =
      `https://query1.finance.yahoo.com/v8/finance/chart/` +
      `${encodeURIComponent(symbol)}?interval=${spec.yahoo}` +
      `&range=${spec.range}&includePrePost=false`;

    let yahooResp;
    try {
      yahooResp = await fetch(yahooUrl, {
        headers: { 'User-Agent': YAHOO_UA, Accept: 'application/json' },
      });
    } catch (err) {
      return json({ ok: false, error: '無法連線到 Yahoo Finance' }, 502);
    }
    if (!yahooResp.ok) {
      return json(
        { ok: false, error: `Yahoo HTTP ${yahooResp.status}` },
        502,
      );
    }

    const data = await yahooResp.json();
    const result = data && data.chart && data.chart.result
      ? data.chart.result[0]
      : null;
    if (!result || (data.chart.error && !result.timestamp)) {
      const msg = (data.chart && data.chart.error && data.chart.error.description) ||
        'Yahoo 查無此標的';
      return json({ ok: false, error: msg }, 404);
    }

    const timestamps = result.timestamp || [];
    const quote = (result.indicators && result.indicators.quote &&
      result.indicators.quote[0]) || {};
    const candles = [];
    for (let i = 0; i < timestamps.length; i++) {
      const close = quote.close && quote.close[i];
      if (close == null) continue; // skip holidays / null bars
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
      return json({ ok: false, error: '查無台美股資料' }, 404);
    }

    const finalCandles = spec.aggregate > 0
      ? aggregate(candles, spec.aggregate)
      : candles;

    return json({
      ok: true,
      market: (result.meta && (result.meta.exchangeName ||
        result.meta.fullExchangeName)) || '',
      currency: (result.meta && result.meta.currency) || '',
      candles: finalCandles.slice(-300),
    });
  },
};
