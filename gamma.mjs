// Compact gamma levels per expiration set from one raw chain. Shared by the server (live) and the learner (archived
// chains), so a rebuilt decision sees the same SPX, /ES and QQQ gamma the paper bot saw. Follows the math.js clock.
import { buildMarket } from './public/js/data.js';
import { computeLevels, groupExps } from './public/js/levels.js';

export function gammaOf(raw) {
  const mkt = buildMarket(raw);
  const groups = {};
  for (const g of ['daily', 'next', 'weekly', 'monthly']) {
    const ex = groupExps(mkt, g, []);
    if (!ex.length) continue;
    const r = computeLevels(mkt, ex);
    if (!r.total) continue; // Schwab sends zero open interest for some index expirations overnight: unknown, not "positive gamma"
    groups[g] = { regime: r.regime, total: r.total, flip: r.flip, em: r.em, exps: ex, levels: Object.fromEntries(Object.entries(r.levels).map(([k, v]) => [k, v.price])) };
  }
  return { symbol: raw.symbol, spot: mkt.spot, prevClose: raw.quote?.prev_day_close ?? null, timestamp: raw.timestamp, basis: raw.basis ?? null, groups };
}

// CME doesn't publish ES options data for free, so /ES gamma = SPX gamma shifted by the ES-SPX basis.
export function esChainOf(spx, basis, esLast = null) {
  const shift = Math.round(basis * 4) / 4; // ES ticks in 0.25s
  const q = spx.quote;
  return {
    ...spx, symbol: 'ES', basis: shift,
    // Spot is SPX-equivalent (SPX + basis) so ES levels are exactly SPX levels + basis; es_last is the live future.
    quote: { ...q, symbol: 'ES', current_price: q.current_price + shift, close: q.close + shift, prev_day_close: q.prev_day_close + shift, spx_price: q.current_price, basis: shift, es_last: esLast },
    contracts: spx.contracts.map((c) => { const x = c.slice(); x[2] = c[2] + shift; return x; }),
  };
}

// ES-SPX basis: median difference of the last 6 matching 5-minute closes (bars as returned by getCandles).
export function basisOf(es, spx, untilSec = Infinity) {
  const sp = new Map(spx.candles.map((c) => [c.time, c.close]));
  const rows = es.candles.filter((c) => sp.has(c.time) && c.time <= untilSec);
  const diffs = rows.slice(-6).map((c) => c.close - sp.get(c.time)).sort((a, b) => a - b);
  if (!diffs.length) return null;
  return { basis: diffs[Math.floor(diffs.length / 2)], es: rows.at(-1).close, esTime: rows.at(-1).time };
}
