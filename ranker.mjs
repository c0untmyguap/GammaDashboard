// Confluence ranker: ranks every single signal and every combination of up to 6 by how far the actual move
// landed from the move that was expected while those signals agreed.
//
// Two data sets:
//   history  about 180 sessions of 15-minute SPY bars (Schwab; ~60 from Yahoo when not signed in). Only signals that need no option chain (HISTORY_SIGS).
//   live     every signal, logged every 30 minutes by this server to DATA_DIR/signals/YYYY-MM-DD.jsonl
//            (real-time Schwab data only). Signals that are still "watching" are logged too.
//
// Expected move: 0.8 sigma is the average size of a move for the window's implied volatility.
//   bull / bear  0.8 sigma in that direction        range  a 0.4 sigma move or smaller       move  a 1.2 sigma move or bigger
// Deviation = actual - expected, signed so that higher is better for the thesis, averaged over snapshots. "Any time" (no
// signal) is the bar to beat. The t-stat groups snapshots by session, so one day counts as one piece of evidence.
// Do NOT average per session first: "price above VWAP" switches off as price falls, so days that reversed right after a
// brief reading would weigh as much as days that held, which makes every trend signal look bad even on a random walk.
import fs from 'node:fs';
import path from 'node:path';
import { closeMin } from './public/js/math.js';
import { buildSignals } from './public/js/confluence.js';
import { withClock } from './public/js/math.js';
import { sessions, intradayProfile, realizedVol, rsi, vixStats } from './public/js/indicators.js';

export const RANK = { minVote: 0.5, maxSize: 6, proofN: 20, top: 60 };
// t needed to stay under a 5% chance of even one lucky winner among n tries (normal tail approximation): about 3.1 for 50, 4.1 for 2,400
export const proofT = (n) => { const a = 2 * Math.log(Math.max(n, 2) / 0.05); return Math.max(2, Math.sqrt(a - Math.log(a) - Math.log(2 * Math.PI))); };
// Few sessions make extreme t-stats more common: normal -> Student t quantile (second-order expansion), so 3.6 becomes about 4.4 at 20 sessions.
export const fewer = (z, n) => { const v = Math.max(4, n - 1); return z + (z ** 3 + z) / (4 * v) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * v * v); };
export const HISTORY_SIGS = ['vwap', 'avwap', 'vtrend', 'character', 'ivrv', 'vix', 'orb', 'pday', 'gap', 'vixday', 'rsi'];
const THESES = { bull: { exp: 0.8, v: (z) => z }, bear: { exp: 0.8, v: (z) => -z }, range: { exp: -0.4, v: (z) => -Math.abs(z) }, move: { exp: 1.2, v: (z) => Math.abs(z) } };
const WINDOWS = { close: { h: 'daily', overlap: 1 }, gap: { h: 'daily', overlap: 1 }, week: { h: 'weekly', overlap: 5 } };

const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute, dow: p.weekday };
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const dkey = (t, off) => new Date((t + off) * 1000).toISOString().slice(0, 10);

// Votes of one signal per thesis; a premium vote counts as range (sell) or move (buy).
function votes(s) {
  const d = s.raw || s.dir, v = s.vol || {};
  const o = { bull: d.bull || 0, bear: d.bear || 0, range: Math.max(d.range || 0, v.short || 0), move: Math.max(d.move || 0, v.long || 0) };
  return Object.fromEntries(Object.entries(o).filter(([, x]) => x >= RANK.minVote));
}
export function pack(signals) {
  const o = {};
  for (const s of signals) if (!s.na || s.raw) { const v = votes(s); if (Object.keys(v).length) o[s.id] = v; }
  return o;
}

// ---------- outcomes ----------
// rows: { date, t, S, iv: {daily, weekly}, sig: {daily, weekly} } -> move in sigmas for one window, or null if not known yet.
export function outcomes(rows, win, daily) {
  const off = daily.gmtoffset || 0, today = et();
  const c = daily.candles.filter((x) => dkey(x.time, off) !== today.date || today.hm >= 975);
  const at = new Map(c.map((x, i) => [dkey(x.time, off), i])), { h } = WINDOWS[win];
  return rows.flatMap((r) => {
    const i = at.get(r.date), hm = et(r.t).hm;
    if (i == null || !(r.iv[h] > 0)) return [];
    if (win === 'gap' && hm < 930) return []; // only the last half hour is a fair time to hold for tomorrow's open
    const end = win === 'close' ? c[i].close : win === 'gap' ? c[i + 1]?.open : c[i + 5]?.close;
    if (end == null) return [];
    const dayFrac = win === 'close' ? (0.65 * Math.max(15, closeMin(r.date) - hm)) / 390 : win === 'gap' ? 0.35 : 5; // a day's variance: about 65% session, 35% overnight
    const sd = r.iv[h] * Math.sqrt(dayFrac / 252); // as a fraction of price
    return [{ date: r.date, t: r.t, sig: r.sig[h] || {}, z: (end / r.S - 1) / sd, sdPts: sd * r.S * 10 }]; // SPX points = SPY x 10
  });
}

// ---------- ranking ----------
// One snapshot seen through one thesis: deviation in sigmas plus the display numbers.
const score = (o, th) => {
  const dev = th.v(o.z) - th.exp, dirl = th.exp === 0.8;
  return { date: o.date, dev, pts: dev * o.sdPts, exp: Math.abs(th.exp) * o.sdPts, act: (dirl ? th.v(o.z) : Math.abs(o.z)) * o.sdPts, hit: (dirl ? th.v(o.z) > 0 : th.exp < 0 ? Math.abs(o.z) < 0.8 : Math.abs(o.z) > 0.8) ? 1 : 0 };
};
const summary = (l) => ({ n: new Set(l.map((x) => x.date)).size, ...Object.fromEntries(['dev', 'pts', 'exp', 'act', 'hit'].map((k) => [k, mean(l.map((x) => x[k]))])) });

// Average deviation with the signals on minus at any time, and its t-stat grouped by session.
// Overlapping multi-day windows count as fewer sessions.
export function edge(all, sel, overlap = 1) {
  const on = new Set(sel), ma = mean(all.map((x) => x.dev)), ms = mean(sel.map((x) => x.dev)), by = new Map();
  for (const x of all) by.set(x.date, (by.get(x.date) || 0) + (on.has(x) ? (x.dev - ms) / sel.length : 0) - (x.dev - ma) / all.length);
  const se = Math.sqrt([...by.values()].reduce((q, v) => q + v * v, 0) * overlap);
  return { edge: ms - ma, t: se > 1e-9 ? (ms - ma) / se : 0 };
}

export function rank(rows, win, daily, { min = 10, names = {} } = {}) {
  const obs = outcomes(rows, win, daily), overlap = WINDOWS[win].overlap;
  const out = { window: win, obs: obs.length, sessions: new Set(obs.map((o) => o.date)).size, tested: 0, theses: {} };
  for (const [tid, th] of Object.entries(THESES)) {
    const all = obs.map((_, i) => i);
    if (!all.length) { out.theses[tid] = { base: null, list: [], passed: 0 }; continue; }
    const sc = obs.map((o) => score(o, th)), base = summary(sc);
    const dates = [...new Set(obs.map((o) => o.date))].sort(), mid = dates[Math.floor(dates.length / 2)]; // same calendar split for every row
    const ids = [...new Set(obs.flatMap((o) => Object.keys(o.sig).filter((k) => o.sig[k][tid])))];
    const list = [];
    let tested = 0;
    const visit = (from, combo, idx) => {
      for (let j = from; j < ids.length; j++) {
        const next = idx.filter((i) => obs[i].sig[ids[j]]?.[tid]);
        if (combo.length && next.length === idx.length) continue; // adds nothing to the smaller combo
        if (new Set(next.map((i) => obs[i].date)).size < min) continue;
        const ids2 = [...combo, ids[j]];
        tested++;
        const sel = next.map((i) => sc[i]), m = summary(sel);
        const halves = [(x) => x.date < mid, (x) => x.date >= mid].map((f) => { const q = sel.filter(f); return q.length ? mean(q.map((x) => x.dev)) - mean(sc.filter(f).map((x) => x.dev)) : 0; });
        list.push({ ids: ids2, names: ids2.map((x) => names[x] || x), ...m, ...edge(sc, sel, overlap), halves, nEff: m.n / overlap });
        if (ids2.length < RANK.maxSize) visit(j + 1, ids2, next);
      }
    };
    visit(0, [], all);
    out.tested += tested;
    list.sort((a, b) => b.dev - a.dev);
    out.theses[tid] = { base, tested, list: [...list.filter((x) => x.ids.length === 1), ...Array.from({ length: RANK.maxSize - 1 }, (_, k) => list.filter((x) => x.ids.length === k + 2).slice(0, RANK.top)).flat()].sort((a, b) => b.dev - a.dev) };
  }
  // The bar rises with the number of combinations tried in all four theses.
  out.needT = proofT(out.tested);
  for (const th of Object.values(out.theses)) {
    for (const x of th.list) x.status = x.nEff < RANK.proofN ? 'few' : x.t >= fewer(out.needT, x.nEff) && x.halves.every((v) => v > 0) ? 'holds' : x.edge > 0 ? 'weak' : 'worse';
    th.passed = th.list.filter((x) => x.status === 'holds').length;
  }
  return out;
}

// ---------- history from price bars ----------
// Walks past sessions bar by bar (15- or 5-minute). Every reading uses only what was known at that bar's close.
export function replayer(bars, daily, vix, vixBars = null) {
  const off = bars.gmtoffset || 0, cs = bars.candles, ss = sessions(cs, off), dOff = daily.gmtoffset || 0, barSec = cs[1].time - cs[0].time;
  const dIdx = new Map(daily.candles.map((c, i) => [dkey(c.time, dOff), i]));
  const vb = new Map((vixBars?.candles || []).map((c) => [c.time, c.close])), days = [];
  for (let i = 5; i < ss.length; i++) {
    const { date, start, end } = ss[i], di = dIdx.get(date);
    if (di == null || di < 29 || (end - start) * barSec < 18000) continue; // also skips early closes and unfinished sessions
    const vixUpTo = vix.candles.filter((c) => dkey(c.time, vix.gmtoffset || 0) < date); // prior closes only
    const past = daily.candles.slice(0, di), iv = vixUpTo.at(-1)?.close / 100;
    if (!(iv > 0) || vixUpTo.length < 21) continue;
    const rsiD = rsi(past.map((c) => c.close)), vs = vixStats(vixUpTo), rv5 = realizedVol(past, 5), rv20 = realizedVol(past, 20);
    const y = cs.slice(ss[i - 1].start, ss[i - 1].end + 1), vol = (c) => c.volume || 1;
    const prev = { high: Math.max(...y.map((c) => c.high)), low: Math.min(...y.map((c) => c.low)), close: y.at(-1).close, pv: y.reduce((q, c) => q + ((c.high + c.low + c.close) / 3) * vol(c), 0), vol: y.reduce((q, c) => q + vol(c), 0) };
    const signalsAt = (b) => {
      const t = (cs[b].time + barSec) * 1000, S = cs[b].close, ip = intradayProfile(cs.slice(ss[i - 5].start, b + 1), off);
      const v = vb.get(cs[b].time), vixNow = vs && { ...vs, chg: v ? v / vixUpTo.at(-1).close - 1 : null, day: date };
      const sig = {}, names = {};
      for (const h of ['daily', 'weekly']) {
        const rv = h === 'daily' ? (ip?.rvIntraday || rv5) : (rv5 + rv20) / 2;
        const lv = { levels: {}, regime: 'positive', flip: null }; // gamma votes from this stub are thrown away below
        const list = withClock(t, () => buildSignals({ S, horizon: h, lv, all: {}, ip, iv: { atm: iv }, rv, rsiD, vix: vixNow, mem: null, sm: S * iv * Math.sqrt(1 / 252), idx: {}, symbol: 'SPY', flow: null }));
        const keep = list.filter((s) => HISTORY_SIGS.includes(s.id));
        for (const s of keep) names[s.id] = s.name;
        sig[h] = pack(keep);
      }
      return { t, S, sig, names };
    };
    days.push({ date, start, end, iv, prev, signalsAt });
  }
  return { candles: cs, barSec, days };
}

export function replayRows(bars, daily, vix, vixBars = null) {
  const rep = replayer(bars, daily, vix, vixBars), names = {}, rows = [];
  for (const d of rep.days) {
    for (let b = d.start + 1800 / rep.barSec - 1; b <= d.end; b += 1800 / rep.barSec) { // every half hour from 10:00, at the close of the bar
      if (et((rep.candles[b].time + rep.barSec) * 1000).hm > 945) break;
      const { t, S, sig, names: n } = d.signalsAt(b);
      Object.assign(names, n);
      rows.push({ date: d.date, t, S, iv: { daily: d.iv, weekly: d.iv }, sig });
    }
  }
  return { rows, names };
}

// ---------- live log ----------
export function startRanker({ dir, getCandles, getHistory, getContext }) {
  const root = path.join(dir, 'signals');
  const rows = [], names = {};
  const add = (r) => { rows.push(r); Object.assign(names, r.names); };
  try {
    for (const f of fs.readdirSync(root).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort()) {
      for (const l of fs.readFileSync(path.join(root, f), 'utf8').split('\n')) { try { if (l.trim()) add(JSON.parse(l)); } catch { /* torn last line */ } }
    }
  } catch { /* nothing logged yet */ }
  let busy = false, lastSlot = '', msg = 'Waiting for the next regular session.';

  async function tick() {
    const t = et(), slot = Math.floor(t.hm / 30) * 30, key = `${t.date} ${slot}`;
    if (!getContext || busy || key === lastSlot || ['Sat', 'Sun'].includes(t.dow) || slot < 600 || slot > closeMin(t.date) - 30 || t.hm - slot > 10) return;
    if (rows.some((r) => r.slot === key)) { lastSlot = key; return; }
    busy = true;
    try {
      const c = await getContext();
      if (!c) return;
      if (c.raw.delayed !== false) { msg = 'Paused: option data is delayed. Sign in to Schwab with the Data button.'; return; }
      if (!String(c.raw.quote?.last_trade_time || '').startsWith(t.date)) { msg = 'No SPY trades yet today.'; return; }
      const r = { slot: key, date: t.date, t: Date.now(), S: c.mkt.spot, iv: {}, sig: {}, names: {} };
      for (const h of ['daily', 'weekly']) {
        const env = c.env(h);
        if (!env) continue;
        const list = buildSignals(env);
        r.iv[h] = env.iv.atm;
        r.sig[h] = pack(list);
        for (const s of list) r.names[s.id] = s.name;
      }
      fs.mkdirSync(root, { recursive: true });
      fs.appendFileSync(path.join(root, `${t.date}.jsonl`), `${JSON.stringify(r)}\n`);
      add(r);
      lastSlot = key;
      msg = 'Logging every 30 minutes.';
    } catch (e) { msg = `Last log failed: ${e.message}`; console.error(`[ranker] ${msg}`); } finally { busy = false; }
  }

  async function report({ src = 'history', win = 'close', min = 10 }) {
    if (!WINDOWS[win]) throw new Error('Unknown window');
    const daily = await getCandles('SPY', '1d');
    let set = { rows, names };
    if (src !== 'live') {
      const long = getHistory ? await Promise.all(['SPY', 'VIX'].map(getHistory)).catch(() => null) : null; // Schwab, when signed in
      const [bars, vixBars, vix] = await Promise.all([long?.[0] ?? getCandles('SPY', '15m60'), long?.[1] ?? getCandles('^VIX', '15m60').catch(() => null), getCandles('^VIX', '1d')]);
      set = replayRows(bars, daily, vix, vixBars);
    }
    const r = rank(set.rows, win, daily, { min: Math.max(1, Math.min(60, Math.round(+min) || 10)), names: set.names });
    return { src, ...r, from: set.rows[0]?.date ?? null, to: set.rows.at(-1)?.date ?? null, live: { logged: rows.length, sessions: new Set(rows.map((x) => x.date)).size, msg }, proofN: RANK.proofN };
  }

  if (getContext) { setInterval(tick, 60e3); tick(); }
  return { report, tick, log: () => ({ rows, names }) };
}
