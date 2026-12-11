// Prior-session context for the watch-only signals in confluence.js (extraSignals): the last archived chain of each of the
// previous few sessions, reduced to walls, gamma totals, put/call volume and skew per expiration. Built once per day
// and symbol from DATA_DIR/archive, so the live trader and the learner's rebuilds read exactly the same history.
import fs from 'node:fs';
import path from 'node:path';
import { readArchive } from './archive.mjs';
import { buildMarket } from './public/js/data.js';
import { computeLevels, groupExps } from './public/js/levels.js';
import { ivProfile } from './public/js/indicators.js';
import { withClock } from './public/js/math.js';
import { prevSession } from './quant.mjs';

const GROUPS = ['daily', 'next', 'weekly', 'monthly'];

// One archived chain reduced to what the signals compare against.
export function summarize(chain, savedAt) {
  return withClock(savedAt, () => {
    const mkt = buildMarket(chain), groups = {};
    for (const g of GROUPS) {
      const ex = groupExps(mkt, g, []);
      const r = ex.length ? computeLevels(mkt, ex) : null;
      if (!r?.total) continue;
      groups[g] = { exps: ex, total: r.total, gross: Math.abs(r.totC) + Math.abs(r.totP), regime: r.regime, flip: r.flip, cw: r.levels.CW?.price ?? null, pw: r.levels.PW?.price ?? null };
    }
    let cv = 0, pv = 0;
    for (const x of mkt.byExp.values()) { for (const o of x.calls.values()) cv += o.vol > 0 ? o.vol : 0; for (const o of x.puts.values()) pv += o.vol > 0 ? o.vol : 0; }
    const skew = {};
    for (const e of mkt.exps.slice(0, 8)) { const iv = ivProfile(mkt, e); if (iv && Number.isFinite(iv.skew)) skew[e] = +iv.skew.toFixed(5); }
    return { savedAt, spot: mkt.spot, groups, pc: cv ? pv / cv : null, skew };
  });
}

export function makePrior({ dir, sessions = 5 }) {
  const cache = new Map();
  function lastChain(sym, d) {
    let f = null;
    try { f = fs.readdirSync(path.join(dir, 'archive', d)).filter((x) => new RegExp(`^${sym}-\\d{4}\\.json\\.gz$`).test(x)).sort().at(-1); } catch { return null; }
    if (!f) return null;
    try { const a = readArchive(dir, d, f); return { date: d, ...summarize(a.chain, a.savedAt) }; } catch { return null; }
  }
  // { last, hist }: the session right before `date` (null if it was not archived) and up to `sessions` archived ones.
  return function prior(sym, date) {
    const key = `${sym}|${date}`;
    if (cache.has(key)) return cache.get(key);
    const hist = [];
    let d = date;
    for (let i = 0; i < sessions + 6 && hist.length < sessions; i++) {
      d = prevSession(d);
      const s = lastChain(sym, d);
      if (s) hist.push(s);
    }
    const out = { date, last: hist[0]?.date === prevSession(date) ? hist[0] : null, hist };
    cache.set(key, out);
    while (cache.size > 20) cache.delete(cache.keys().next().value);
    return out;
  };
}
