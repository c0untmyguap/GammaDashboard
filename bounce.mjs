// Bounce test: when SPY comes back to a level, does it bounce or break? Ranks every level, every signal that agrees with the
// bounce, and every combination of them up to 6.
//
// Touch    price was at least ARM sigma away from the level, and a 5-minute bar now reaches it. Levels use earlier bars only.
// Outcome  from that bar's close: +1 if price first moves STEP sigma away from the level (bounce), -1 if it first moves STEP
//          sigma through it (break), 0 if one bar spans both; at the close of the session, the part of the way it got.
// A random walk scores 0 on average, so 0 is the bar to beat. "Placebo" levels (real ones shifted by 0.35-0.6 sigma) are shown
// as a second check: a real level should beat a meaningless one. Sigma is one day's move at the prior VIX close.
//
//   history  price levels on about 180 sessions of Schwab 5-minute bars (about 60 days from Yahoo)
//   live     adds SPX gamma levels (call/put wall, flip, AG, NG, power strike) from the 3-minute flow log, in SPY prices,
//            and the gamma signals from the ranker's 30-minute log
import { replayer, proofT, fewer } from './ranker.mjs';

export const BOUNCE = { arm: 0.15, step: 0.25, near: 0.06, minVote: 0.5, maxSize: 6, minN: 20, top: 40 };
const LEVEL_NAMES = { vwap: 'Session VWAP', avwap: '2D AVWAP', pdh: 'Prior day high', pdl: 'Prior day low', pdc: 'Prior day close', orh: 'Opening range high', orl: 'Opening range low', open: "Today's open", cw: 'SPX call wall', pw: 'SPX put wall', flip: 'SPX gamma flip', ag: 'SPX AG', ng: 'SPX NG', ps: 'SPX power strike' };
const GAMMA = ['cw', 'pw', 'flip', 'ag', 'ng', 'ps'];
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// Which came first after bar b: a move of d away from the level (side = +1 up, -1 down) or d through it?
function resolve(cs, b, end, side, d) {
  const C = cs[b].close, up = C + d, dn = C - d;
  for (let j = b + 1; j <= end; j++) {
    const hi = cs[j].high >= up, lo = cs[j].low <= dn;
    if (hi && lo) return 0;
    if (hi) return side;
    if (lo) return -side;
  }
  return Math.max(-1, Math.min(1, (side * (cs[end].close - C)) / d));
}

// levels: id -> price known before bar b. state: id -> armed side (+1 = price above, so a touch tests support).
function touches(levels, bar, prevClose, state, sd) {
  const out = [];
  for (const [id, L] of Object.entries(levels)) {
    if (!(L > 0)) continue;
    const s = (state[id] ||= { side: 0 });
    if (s.side > 0 && bar.low <= L && prevClose > L) { out.push([id, 1, L]); s.side = 0; }
    else if (s.side < 0 && bar.high >= L && prevClose < L) { out.push([id, -1, L]); s.side = 0; }
    const away = (bar.close - L) / sd; // (re)arm only once price has moved clear of the level
    if (Math.abs(away) >= BOUNCE.arm) s.side = Math.sign(away);
  }
  return out;
}

// One event per bar and side. items = levels touched or close by, "held" (closed back on its own side), agreeing signals.
export function bounceEvents(rep, { gammaAt = null, loggedSig = null, names = {}, from = '' } = {}) {
  const events = [], cs = rep.candles;
  for (const day of rep.days) {
    if (day.date < from) continue;
    const { start, end, date, prev } = day, sd = day.iv * cs[start].open / Math.sqrt(252), d = BOUNCE.step * sd, orBars = Math.round(1800 / rep.barSec);
    const state = {}, fake = {};
    let pv = 0, vol = 0, apv = prev.pv, avol = prev.vol;
    let orh = -Infinity, orl = Infinity;
    for (let b = start; b <= end; b++) {
      const bar = cs[b], n = b - start, levels = { pdh: prev.high, pdl: prev.low, pdc: prev.close };
      if (n) Object.assign(levels, { vwap: pv / vol, avwap: apv / avol, open: cs[start].open });
      if (n >= orBars) Object.assign(levels, { orh, orl });
      if (gammaAt) Object.assign(levels, gammaAt(bar.time) || {});
      const prevClose = n ? cs[b - 1].close : bar.open, last = end - b < 3600 / rep.barSec; // no new events in the last hour
      const hit = touches(levels, bar, prevClose, state, sd);
      const shift = Object.fromEntries(Object.entries(levels).flatMap(([id, L], i) => [[`${id}+`, L + (0.35 + 0.05 * (i % 6)) * sd], [`${id}-`, L - (0.35 + 0.05 * (i % 6)) * sd]]));
      const fakeHit = touches(shift, bar, prevClose, fake, sd);
      const tp = (bar.high + bar.low + bar.close) / 3, v = bar.volume || 1;
      pv += tp * v; vol += v; apv += tp * v; avol += v;
      if (n < orBars) { orh = Math.max(orh, bar.high); orl = Math.min(orl, bar.low); }
      if (n < 3 || last) continue;
      for (const side of [1, -1]) {
        const f = fakeHit.filter((x) => x[1] === side);
        if (f.length) events.push({ date, placebo: true, items: [], y: resolve(cs, b, end, side, d), pts: d * 10 });
        const l = hit.filter((x) => x[1] === side);
        if (!l.length) continue;
        const L = l[0][2], items = new Set(Object.entries(levels).filter(([id, p]) => l.some((x) => x[0] === id) || Math.abs(p - L) <= BOUNCE.near * sd).map(([id]) => `lv:${id}`));
        if (side * (bar.close - L) > 0) items.add('held');
        const at = day.signalsAt(b), logged = loggedSig?.(at.t);
        Object.assign(names, at.names);
        const sig = { ...at.sig.daily, ...(logged || {}) }, want = side > 0 ? 'bull' : 'bear';
        for (const [id, vote] of Object.entries(sig)) { if (vote[want] >= BOUNCE.minVote) items.add(id); else if (vote.range >= BOUNCE.minVote) items.add(`${id}~`); }
        events.push({ date, side, t: at.t, items: [...items], y: resolve(cs, b, end, side, d), pts: d * 10 });
      }
    }
  }
  return events;
}

// Average result with a t-stat against 0, grouped by session.
export function tstat(list) {
  const m = mean(list.map((x) => x.y)), by = new Map();
  for (const x of list) by.set(x.date, (by.get(x.date) || 0) + x.y - m);
  const se = Math.sqrt([...by.values()].reduce((a, v) => a + v * v, 0)) / list.length;
  return { n: by.size, touches: list.length, avg: m, pts: mean(list.map((x) => x.y * x.pts)), step: mean(list.map((x) => x.pts)), right: mean(list.map((x) => (x.y > 0 ? 1 : x.y < 0 ? 0 : 0.5))), t: se > 1e-9 ? m / se : 0 };
}

export function rankBounces(events, { min = BOUNCE.minN, names = {} } = {}) {
  const real = events.filter((e) => !e.placebo), fake = events.filter((e) => e.placebo);
  if (!real.length) return { base: null, placebo: null, tested: 0, sessions: 0, list: [], needT: null };
  const ids = [...new Set(real.flatMap((e) => e.items))], dates = [...new Set(real.map((e) => e.date))].sort(), mid = dates[Math.floor(dates.length / 2)], list = [];
  const label = (k) => (k === 'held' ? 'closed back on its side' : k.startsWith('lv:') ? `@ ${LEVEL_NAMES[k.slice(3)] || k.slice(3)}` : k.endsWith('~') ? `${names[k.slice(0, -1)] || k.slice(0, -1)} (range)` : names[k] || k);
  for (const e of real) e.set = new Set(e.items);
  const visit = (from, combo, set) => {
    for (let j = from; j < ids.length; j++) {
      const next = set.filter((e) => e.set.has(ids[j]));
      if (combo.length && next.length === set.length) continue; // adds nothing to the smaller combo
      if (new Set(next.map((e) => e.date)).size < min) continue;
      const c = [...combo, ids[j]], s = tstat(next), halves = [next.filter((e) => e.date < mid), next.filter((e) => e.date >= mid)].map((h) => mean(h.map((e) => e.y)));
      list.push({ ids: c, names: c.map(label), ...s, halves });
      if (c.length < BOUNCE.maxSize) visit(j + 1, c, next);
    }
  };
  visit(0, [], real);
  // Bounces and breaks are both looked for, so every combination counts as two tries.
  const needT = proofT(2 * list.length), placebo = fake.length ? tstat(fake) : null, p0 = placebo?.avg ?? 0;
  for (const x of list) {
    const need = fewer(needT, x.n), dir = Math.sign(x.avg);
    x.status = x.n < BOUNCE.minN ? 'few' : Math.abs(x.t) >= need && x.halves.every((h) => h * dir > 0) && (x.avg - p0) * dir > 0 ? (dir > 0 ? 'bounce' : 'break') : 'weak';
  }
  list.sort((a, b) => b.t - a.t);
  const bySize = (k) => list.filter((x) => x.ids.length === k), keep = new Set(bySize(1));
  for (let k = 2; k <= BOUNCE.maxSize; k++) for (const x of [...bySize(k).slice(0, BOUNCE.top), ...bySize(k).slice(-BOUNCE.top)]) keep.add(x);
  return { base: tstat(real), placebo, tested: list.length, sessions: dates.length, from: dates[0], to: dates.at(-1), needT, proven: list.filter((x) => ['bounce', 'break'].includes(x.status)).length, list: list.filter((x) => keep.has(x)) };
}

export function startBounce({ getCandles, getHistory, getFlowDays, getLog }) {
  async function report({ src = 'history', min }) {
    const [daily, vix] = await Promise.all([getCandles('SPY', '1d'), getCandles('^VIX', '1d')]);
    const long = getHistory ? await Promise.all(['SPY', 'VIX'].map((s) => getHistory(s, 5))).catch(() => null) : null;
    const [bars, vixBars] = long || await Promise.all([getCandles('SPY', '5m60'), getCandles('^VIX', '5m60').catch(() => null)]);
    const rep = replayer(bars, daily, vix, vixBars), names = {}, opt = { names };
    if (src === 'live') {
      // SPX gamma levels known before each bar, moved into SPY prices with the SPY/SPX ratio at that snapshot
      const spy = new Map(bars.candles.map((c) => [c.time, c.close])), snaps = getFlowDays().flatMap((d) => d.snaps), at = [];
      for (const x of snaps) { const s = spy.get(Math.floor(x.t / 1000 / rep.barSec) * rep.barSec - rep.barSec); if (s && x.spot > 0) at.push({ t: x.t, k: s / spxAt(snaps, x), x }); }
      let i = 0;
      opt.gammaAt = (time) => { while (i + 1 < at.length && at[i + 1].t <= time * 1000) i++; const a = at[i]; return a && a.t <= time * 1000 && time * 1000 - a.t < 15 * 60e3 ? Object.fromEntries(GAMMA.filter((g) => a.x[g] > 0).map((g) => [g, a.x[g] * a.k])) : null; };
      const { rows, names: ln } = getLog();
      Object.assign(names, ln);
      opt.loggedSig = (t) => { const r = rows.filter((x) => x.t <= t && t - x.t < 35 * 60e3).at(-1); return r?.sig.daily; };
      opt.from = getFlowDays()[0]?.date ?? '9999';
    }
    const r = rankBounces(bounceEvents(rep, opt), { min: Math.max(1, Math.min(60, Math.round(+min) || (src === 'live' ? 3 : BOUNCE.minN))), names });
    return { src, ...r, cfg: BOUNCE, flowSessions: getFlowDays().length };
  }
  return { report };
}
// SPX at the close of the last finished 5-minute bar before a snapshot, so it pairs with SPY at the same moment.
function spxAt(snaps, x) {
  const t = Math.floor(x.t / 3e5) * 3e5;
  let best = x;
  for (const s of snaps) if (Math.abs(s.t - t) < Math.abs(best.t - t)) best = s;
  return best.spot;
}
