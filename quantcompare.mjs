// Which Quant Levels build is the better indicator: from the previous close (what the chart shows), from a pre-market
// chain, or from a chain just after the open? Each trading day this snapshots the pre-market and open builds, then after
// the close scores all three on the day's 1-minute bars:
//   reactions  a level touched after price was away from it: did it hold (bounce) or break? Same step for every build.
//   pin        how far the close finished from AG, P1 and max pain, in expected moves
//   EM         did today's open ± the build's 0DTE straddle contain the day's high and low
//   signals    the bot's two Quant signals every 5 minutes, scored like the daily review: from each snapshot to the close
// Results: DATA_DIR/quant-compare/YYYY-MM-DD.json, and a running total across days at /api/quant-compare.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './safefile.mjs';
import { hasOpenInterest, readArchive } from './archive.mjs';
import { quantLevels, straddle } from './quant.mjs';
import { quantSignals } from './public/js/confluence.js';
import { closeMin } from './public/js/math.js';

export const QC = {
  syms: ['SPY', 'SPX', 'QQQ'],
  probes: [480, 540, 555, 565], // 8:00, 9:00, 9:15, 9:25 ET
  openAt: 572, // 9:32 ET, once opening quotes have settled
  grace: 20, // minutes a missed snapshot may still be taken
  evalFrom: 575, // score from 9:35 so every build already exists
  stepEm: 0.2, // a bounce or break is 0.2 of the expected move away from the level
};
const BUILDS = ['close', 'pre', 'open'];
const LEVELS = [['ag', 'AG'], ['p1', 'P1'], ['n1', 'N1'], ['mp', 'MP'], ['mp0', 'MP 0DTE']];

const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute, dow: p.weekday };
}
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// One build from a live chain, with what it says about the data's quality.
export function snapshot(raw, date, at = Date.now()) {
  const today = raw.expirations.indexOf(date), s = straddle(raw, date);
  const near = today < 0 ? [] : raw.contracts.filter((c) => c[0] === today && Math.abs(c[2] / raw.quote.current_price - 1) < 0.01);
  return {
    t: at, quoteTime: raw.timestamp, spot: raw.quote.current_price, source: raw.source, oiOk: hasOpenInterest(raw),
    quoted: near.length ? near.filter((c) => c[3] > 0 && c[4] > 0).length / near.length : 0, // share of near-the-money 0DTE contracts with a live bid and ask
    em: s?.em ?? null, levels: quantLevels(raw, date, at),
  };
}

// Touches of `level` in 1-minute bars from index i0: bounce = moved `step` back to the side it came from first.
export function reactions(bars, level, step, i0) {
  let armed = false, side = 0, n = 0, bounce = 0, brk = 0;
  for (let i = i0; i < bars.length; i++) {
    const b = bars[i];
    if (!armed) { if (Math.abs(b.close - level) >= step) { armed = true; side = Math.sign(b.close - level); } continue; }
    if (b.low > level || b.high < level) { side = Math.sign(b.close - level) || side; continue; }
    let out = 0; // touched: from this bar's close, which comes first?
    for (let j = i + 1; j < bars.length && !out; j++) {
      const up = bars[j].high >= level + step, dn = bars[j].low <= level - step;
      if (up && dn) break; // both in one bar: unknown order, not counted
      if (up) out = side > 0 ? 1 : -1;
      else if (dn) out = side < 0 ? 1 : -1;
      if (out) i = j;
    }
    if (out) { n++; if (out > 0) bounce++; else brk++; }
    armed = false;
  }
  return { n, bounce, brk };
}

// Score every build on one symbol's session.
export function scoreDay({ date, bars, builds, prevEm }) {
  const open = bars[0].open, close = bars.at(-1).close, high = Math.max(...bars.map((b) => b.high)), low = Math.min(...bars.map((b) => b.low));
  const ref = builds.close?.em ?? builds.open?.em ?? builds.pre?.em; // one yardstick for every build
  if (!ref) return null;
  const step = QC.stepEm * ref, sd = ref / 0.8; // an ATM straddle is about 0.8 of a 1-sigma move
  const i0 = bars.findIndex((b) => minuteOf(b) >= QC.evalFrom), end = closeMin(date);
  const out = { open, close, high, low, ref, step, builds: {} };
  for (const k of BUILDS) {
    const B = builds[k];
    if (!B?.levels) { out.builds[k] = null; continue; }
    const L = B.levels, em = B.em ?? ref;
    const lv = [...LEVELS.map(([id, name]) => [name, L[id]]), ['+EM', open + em], ['−EM', open - em]].filter(([, p]) => p != null);
    const react = Object.fromEntries(lv.map(([name, p]) => [name, { price: +p.toFixed(2), ...reactions(bars, p, step, i0) }]));
    const tot = Object.values(react).reduce((a, r) => ({ n: a.n + r.n, bounce: a.bounce + r.bounce }), { n: 0, bounce: 0 });
    const pin = Object.fromEntries([['AG', L.ag], ['P1', L.p1], ['MP', L.mp], ['MP 0DTE', L.mp0]].filter(([, p]) => p != null).map(([n, p]) => [n, +(Math.abs(close - p) / ref).toFixed(3)]));
    // the bot's two Quant signals every 5 minutes
    const sig = {};
    for (let i = i0; i < bars.length; i += 5) {
      const S = bars[i].close, left = end - minuteOf(bars[i]);
      if (left < 30) break;
      const z = (close - S) / (sd * Math.sqrt(left / 390));
      const env = { S, sm: sd, ip: { open, sessionDate: date }, all: {}, quant: { date, levels: L, em, prevEm } };
      for (const s of quantSignals(env)) {
        for (const [th, v] of Object.entries(s.dir || {})) {
          if (!(v >= 0.5)) continue;
          const ok = th === 'bull' ? z > 0 : th === 'bear' ? z < 0 : th === 'range' ? Math.abs(z) < 0.8 : Math.abs(z) > 0.8;
          const key = `${s.id}|${th}`, x = (sig[key] ||= { id: s.id, name: s.name, thesis: th, n: 0, right: 0 });
          x.n++; x.right += ok ? 1 : 0;
        }
      }
    }
    out.builds[k] = {
      em, from: B.from, levels: L, react, held: tot, pin,
      emHeld: high - open <= em && open - low <= em, emUsed: +(Math.max(high - open, open - low) / em).toFixed(2),
      signals: Object.values(sig),
    };
  }
  return out;
}
const minuteOf = (b) => { const t = et(b.time * 1000); return t.hm; };

export function startQuantCompare({ dir, getChain, getQuant }) {
  const qdir = path.join(dir, 'quant-compare');
  const file = (d) => path.join(qdir, `${d}.json`);
  const load = (d) => { try { return readJson(file(d)) || { date: d, probes: {}, open: null }; } catch { return { date: d, probes: {}, open: null }; } };
  const save = (d, x) => { fs.mkdirSync(qdir, { recursive: true }); writeJson(file(d), x); };
  let busy = false, last = 'Waiting for 8:00 ET on a trading day.';

  async function snapAll(date) {
    const out = {};
    for (const sym of QC.syms) {
      try { out[sym] = snapshot(await getChain(sym), date); } catch (e) { out[sym] = { error: e.message }; }
    }
    return out;
  }

  async function evaluate(date, day) {
    let bars;
    try { bars = readArchive(dir, date, 'bars.json.gz').bars; } catch { return false; } // bars are saved about 16:20
    day.result = {};
    for (const sym of QC.syms) {
      const b = bars[sym]?.['1m']?.candles;
      if (!b?.length) continue;
      const q = await getQuant(sym, date).catch(() => null);
      const preKey = Object.keys(day.probes).filter((k) => day.probes[k][sym]?.oiOk && day.probes[k][sym]?.levels).sort().at(-1);
      const builds = {
        close: q?.levels ? { levels: q.levels, em: q.em, from: q.from } : null,
        pre: preKey ? { ...day.probes[preKey][sym], from: `${date} ${preKey} ET` } : null,
        open: day.open?.[sym]?.oiOk && day.open[sym].levels ? { ...day.open[sym], from: `${date} ${hhmm(QC.openAt)} ET` } : null,
      };
      day.result[sym] = scoreDay({ date, bars: b, builds, prevEm: q?.prevEm ?? null });
    }
    day.evaluatedAt = Date.now();
    return true;
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const t = et();
      if (['Sat', 'Sun'].includes(t.dow)) return;
      const day = load(t.date);
      let changed = false;
      for (const p of QC.probes) {
        const k = hhmm(p);
        if (t.hm >= p && t.hm <= p + QC.grace && t.hm < 570 && !day.probes[k]) { day.probes[k] = await snapAll(t.date); changed = true; last = `Pre-market snapshot ${k} ET saved.`; break; }
      }
      if (!day.open && t.hm >= QC.openAt && t.hm <= QC.openAt + QC.grace) { day.open = await snapAll(t.date); changed = true; last = `Open snapshot saved.`; }
      if (!day.evaluatedAt && t.hm >= closeMin(t.date) + 30 && (day.open || Object.keys(day.probes).length)) {
        if (await evaluate(t.date, day)) { changed = true; last = `Scored ${t.date}.`; console.log(`[quant-compare] ${last}`); }
      }
      if (changed) save(t.date, day);
    } catch (e) { last = `Failed: ${e.message}`; console.error(`[quant-compare] ${last}`); } finally { busy = false; }
  }

  // Running total per build and symbol across every scored day.
  function status() {
    let files = [];
    try { files = fs.readdirSync(qdir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort(); } catch { /* none yet */ }
    const days = files.map((f) => load(f.slice(0, 10)));
    const tot = {};
    for (const d of days) for (const [sym, r] of Object.entries(d.result || {})) for (const k of BUILDS) {
      const b = r?.builds?.[k];
      if (!b) continue;
      const x = ((tot[sym] ||= {})[k] ||= { days: 0, touches: 0, held: 0, emHeld: 0, pinAG: 0, sigN: 0, sigRight: 0 });
      x.days++; x.touches += b.held.n; x.held += b.held.bounce; x.emHeld += b.emHeld ? 1 : 0; x.pinAG += b.pin.AG ?? 0;
      for (const s of b.signals) { x.sigN += s.n; x.sigRight += s.right; }
    }
    for (const s of Object.values(tot)) for (const x of Object.values(s)) { x.heldRate = x.touches ? x.held / x.touches : null; x.sigRate = x.sigN ? x.sigRight / x.sigN : null; x.pinAG /= x.days; }
    return { msg: last, cfg: QC, days: days.length, totals: tot, latest: days.at(-1) || null };
  }

  setInterval(tick, 60e3);
  tick();
  return { status, tick, evaluate: async (date) => { const d = load(date); const ok = await evaluate(date, d); if (ok) save(date, d); return d; } };
}
