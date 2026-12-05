// "Quant Levels" (a third-party thinkorswim script), rebuilt from our own archived chains. Each day's set is computed
// once from the previous session's last archived chain, as of the moment it was saved, and stays fixed all day.
//
// Reverse-engineered from the script for Dec 3, 2026 against our Dec 2 15:45 chains (all 15 levels matched exactly):
//   mp0  = max pain of today's expiration
//   mp   = max pain of the next expiration after today
//   ag   = strike with the most call + put gamma (AG) of the next expiration
//   gp1 / gn1 = P1 / N1 (most positive / negative net gamma) of the next expiration, same gamma model as levels.js
//   th_b = today's ATM straddle before the open. The prior close straddle we use was 4-13% higher (overnight decay).
//   th_r, yrr, yrb (labels and the shaded zone's inner edge) can't be pinned down from one day; yrb is taken as
//   yesterday's th_b.
// The script draws SPX levels on /ES unshifted; here /ES gets SPX levels plus the live ES-SPX basis.
import fs from 'node:fs';
import path from 'node:path';
import { readArchive } from './archive.mjs';
import { buildMarket } from './public/js/data.js';
import { computeLevels } from './public/js/levels.js';

// NYSE full-day holidays, so "the previous session" skips them as well as weekends.
const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);
export function prevSession(date) {
  for (let t = Date.parse(`${date}T12:00:00Z`) - 864e5; ; t -= 864e5) {
    const d = new Date(t), s = d.toISOString().slice(0, 10);
    if (d.getUTCDay() % 6 && !HOLIDAYS.has(s)) return s;
  }
}

export function straddle(raw, exp) {
  const i = raw.expirations.indexOf(exp), spot = raw.quote?.current_price;
  if (i < 0 || !(spot > 0)) return null;
  const by = new Map();
  for (const c of raw.contracts) {
    if (c[0] !== i) continue;
    const [, type, k, bid, ask, last] = c, mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : last > 0 ? last : null;
    if (mid == null) continue;
    const x = by.get(k) || {};
    x[type] = mid;
    by.set(k, x);
  }
  let best = null;
  for (const [k, x] of by) if (x.C != null && x.P != null && (!best || Math.abs(k - spot) < Math.abs(best.k - spot))) best = { k, em: x.C + x.P };
  return best && { strike: best.k, em: best.em, spot };
}

// The script's levels for `date` from a chain saved at `at` (ms) on the session before it.
export function quantLevels(raw, date, at) {
  const real = Date.now;
  Date.now = () => at; // levels.js and data.js read the clock directly; this is synchronous, so nothing else runs meanwhile
  try {
    const mkt = buildMarket(raw), next = raw.expirations.filter((e) => e > date).sort()[0];
    const has = (e) => e && raw.contracts.some((c) => raw.expirations[c[0]] === e && c[7] > 0);
    const n = has(next) ? computeLevels(mkt, [next]) : null, d = has(date) ? computeLevels(mkt, [date]) : null;
    if (!n?.total) return null;
    const L = (id) => n.levels[id]?.price ?? null;
    return { next, mp: L('MP'), ag: L('AG'), p1: L('P1'), n1: L('N1'), mp0: d?.levels.MP?.price ?? null };
  } finally { Date.now = real; }
}

export function makeQuant({ dir, getGamma }) {
  const cache = new Map();
  // From the last chain archived on the session right before `date`: its 0DTE straddle and the level set. An older chain
  // is never used (it would price the wrong day), so after a missed session the levels are live until a chain is archived.
  function archived(src, date) {
    const key = `${src}|${date}`;
    if (cache.has(key)) return cache.get(key);
    const prior = prevSession(date);
    let out = null, f = null;
    try { f = fs.readdirSync(path.join(dir, 'archive', prior)).filter((x) => new RegExp(`^${src}-\\d{4}\\.json\\.gz$`).test(x)).sort().at(-1); } catch { /* nothing archived that day */ }
    if (f) {
      try {
        const j = readArchive(dir, prior, f);
        out = { from: `${prior} ${f.slice(-12, -8)} ET`, em: straddle(j.chain, date)?.em ?? null, levels: quantLevels(j.chain, date, j.savedAt) };
      } catch (e) { console.error(`[quant] ${src} ${prior}: ${e.message}`); }
    }
    if (!out) out = { missing: `No ${src} chain was archived on ${prior}, the session before ${date}.` };
    cache.set(key, out);
    while (cache.size > 60) cache.delete(cache.keys().next().value);
    return out;
  }

  return async function getQuant(sym, date) {
    const src = sym === 'ES' ? 'SPX' : sym;
    const today = archived(src, date), prev = archived(src, prevSession(date));
    let em = today?.em ?? null, emFrom = today?.em ? today.from : null, levels = today?.levels ?? null;
    if (sym === 'ES' && levels) { // /ES trades at SPX + basis
      const b = (await getGamma('ES').catch(() => null))?.basis;
      levels = b == null ? null : Object.fromEntries(Object.entries(levels).map(([k, v]) => [k, typeof v === 'number' ? v + b : v]));
    }
    if (em == null) { // not archived (another ticker, or the server was off): today's live straddle, which shrinks during the day
      const d = (await getGamma(sym).catch(() => null))?.groups?.daily;
      if (d?.em && d.exps?.[0] === date) { em = d.em; emFrom = 'live'; }
    }
    return { symbol: sym, date, from: today?.from ?? null, levels, em, emFrom, prevEm: prev?.em ?? null, missing: today?.missing ?? null };
  };
}
