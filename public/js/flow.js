// SPX intraday flow signals, ported from the "SPX Agg GEX with P_C Divergence" and "ES GEX alert" workbooks:
//   - put/call volume divergence at swing highs/lows, with a 0-100 conviction score
//   - AG (max absolute GEX) and NG (max |net GEX|) strike moves, and net-GEX sign flips
//   - power strike (PS): the projected pin for the close, with a 0-100 confidence
// Snapshots come from flow.mjs every 3 minutes: { t, spot, cv, pv, net, pw, cw, ag, ng, flip, ps, psc }.
//
// A swing is only known LOOKBACK snapshots after it happens, so every outcome here is measured from the
// confirmation, not from the swing. A signal votes in the confluence engine only after its own logged
// outcomes pass EARN; until then it is shown but does not count.
import { cdf, yearsTo, clock, CFG } from './math.js';

export const FLOW = { lookback: 3, smooth: 3, minVol: 200, levelPts: 10, levelHold: 2, outcomeMin: 30, freshMin: 45, minScore: 45 };
// Earned = enough results AND a hit rate clearly above a coin flip (one-sided 90%: about 62% right at n = 30, 56% at n = 100).
export const EARN = { event: 30, ps: 20, z: 1.28 };
const W = { pc: 25, ext: 15, vol: 15, gamma: 20, loc: 15, space: 10, thrust: 15 };
const clamp = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const num = Number.isFinite;

// ---------- one snapshot from the nearest SPX expiration ----------
export function flowSnapshot(mkt, lv, t = clock()) {
  const rows = lv.rows;
  const top = (f) => rows.reduce((m, r) => (!m || f(r) > f(m) ? r : m), null)?.k ?? null;
  const ps = powerStrike(mkt, lv, t);
  return {
    t, spot: mkt.spot, cv: rows.reduce((a, r) => a + r.cVol, 0), pv: rows.reduce((a, r) => a + r.pVol, 0), net: lv.total,
    cw: top((r) => r.cG), pw: top((r) => -r.pG), ag: top((r) => r.abs), ng: top((r) => Math.abs(r.net)), flip: lv.flip, ps: ps?.k ?? null, psc: ps?.conf ?? null,
  };
}

export function powerStrike(mkt, lv, t = clock(), step = 5) {
  const x = mkt.byExp.get(lv.exps[0]), S = mkt.spot;
  if (!x) return null;
  const T = Math.max(yearsTo(x.exp, t), 1 / (365 * 24)), em = S * x.atmIv * Math.sqrt(T);
  if (!(em > 0)) return null;
  const maxNet = Math.max(0, ...lv.rows.map((r) => r.net)), maxVol = Math.max(0, ...lv.rows.map((r) => r.cVol + r.pVol));
  const c = lv.rows.filter((r) => Math.abs(r.k - S) <= 1.5 * em).map((r) => {
    const iv = x.ivAt(r.k), m = (CFG.r - CFG.q - iv * iv / 2) * T, sd = iv * Math.sqrt(T);
    return { k: r.k, prob: cdf((Math.log(S / (r.k - step / 2)) + m) / sd) - cdf((Math.log(S / (r.k + step / 2)) + m) / sd), net: r.net, vol: r.cVol + r.pVol };
  });
  const maxP = Math.max(0, ...c.map((r) => r.prob));
  if (!maxP) return null;
  for (const r of c) r.score = 0.5 * (r.prob / maxP) + 0.35 * (maxNet ? Math.max(0, r.net) / maxNet : 0) + 0.15 * (maxVol ? r.vol / maxVol : 0);
  const best = c.reduce((a, b) => (b.score > a.score ? b : a));
  const within = c.filter((r) => Math.abs(r.k - best.k) <= step).reduce((a, r) => a + r.prob, 0);
  const next = Math.max(0, ...c.filter((r) => Math.abs(r.k - best.k) > step).map((r) => r.score));
  const regime = lv.total > 0 && lv.flip != null && S > lv.flip ? 1 : 0.4;
  return { k: best.k, conf: Math.round(100 * (0.35 * Math.min(1, within / 0.5) + 0.25 * (1 - next / best.score) + 0.2 * regime + 0.2 * Math.max(0, 1 - Math.abs(best.k - S) / em))) };
}

// ---------- put/call divergences ----------
// dayOf: groups snapshots into sessions (only needed when s spans several days, as in the workbook).
export function divergences(s, dayOf = () => 0) {
  const n = s.length, L = FLOW.lookback, same = (i, j) => dayOf(s[i]) === dayOf(s[j]);
  const first = (i) => i === 0 || !same(i, i - 1);
  const civ = s.map((x, i) => (first(i) ? x.cv : Math.max(0, x.cv - s[i - 1].cv)));
  const piv = s.map((x, i) => (first(i) ? x.pv : Math.max(0, x.pv - s[i - 1].pv)));
  const ratio = s.map((_, i) => (civ[i] === 0 || civ[i] + piv[i] < FLOW.minVol ? NaN : piv[i] / civ[i]));
  const pc = s.map((_, i) => avg(ratio.slice(Math.max(0, i - FLOW.smooth + 1), i + 1).filter(num)));
  const perMin = s.map((x, i) => (first(i) ? NaN : (civ[i] + piv[i]) / ((x.t - s[i - 1].t) / 6e4)));
  const move = (i) => (i > 0 && same(i, i - 1) && num(s[i].spot) && num(s[i - 1].spot) ? Math.abs(s[i].spot - s[i - 1].spot) : NaN);
  const out = [], prev = { 1: null, '-1': null };
  for (let i = L; i + L < n; i++) {
    for (const d of [1, -1]) { // 1 = swing low (bullish), -1 = swing high (bearish)
      const before = s.slice(i - L, i).map((x) => d * x.spot), after = s.slice(i + 1, i + L + 1).map((x) => d * x.spot), b = d * s[i].spot;
      if (!num(s[i].spot) || !after.every(num) || !(b < Math.min(...before.filter(num)) && b <= Math.min(...after))) continue;
      const win = pc.slice(i - L, i + L + 1).filter(num);
      const cur = { i, spot: s[i].spot, pc: win.length ? (d > 0 ? Math.max(...win) : Math.min(...win)) : NaN };
      const p = prev[d];
      prev[d] = cur;
      if (!p || !num(cur.pc) || !num(p.pc) || !(b < d * p.spot && d * cur.pc < d * p.pc)) continue;
      // conviction
      const idx = [...Array(i + 1).keys()], day = idx.filter((j) => same(j, i));
      const x = s[i], avg20 = avg(idx.slice(-Math.min(20, i)).filter((j) => same(j, i)).map(move).filter(num)), avgDay = avg(day.map(move).filter(num));
      const volR = avg(perMin.slice(i - L, i + L + 1).filter(num)) / avg(day.map((j) => perMin[j]).filter(num));
      const dists = [d > 0 ? x.pw : x.cw, x.ag, x.flip].filter((v) => v != null && num(v)).map((v) => Math.abs(x.spot - v));
      const loc = x.ag != null && dists.length ? Math.max(0, 1 - Math.min(...dists) / 25) : null;
      const thrust = Math.max(...before.filter(num)) - b;
      const pts = W.pc * clamp((d * (p.pc - cur.pc)) / p.pc / 0.15) + W.ext * clamp((d * (p.spot - cur.spot)) / (3 * avg20)) + W.vol * clamp(volR / 1.5)
        + W.gamma * (x.net > 0 ? 1 : 0.3) + W.loc * (loc ?? 0) + W.space * clamp((x.t - s[p.i].t) / 6e4 / 20) + W.thrust * clamp(thrust / (1.25 * L * avgDay));
      const score = Math.round((100 * pts) / (Object.values(W).reduce((a, v) => a + v, 0) - (loc == null ? W.loc : 0)));
      out.push({ kind: 'div', dir: d, swingT: x.t, swing: x.spot, t: s[i + L].t, at: s[i + L].spot, score, label: score >= 70 ? 'High' : score >= 45 ? 'Medium' : 'Low' });
    }
  }
  return out;
}

// ---------- AG / NG strike moves and net-gamma sign flips ----------
export function levelShifts(s) {
  const out = [];
  for (const k of ['ag', 'ng']) {
    let base = null, pend = null, hold = 0;
    for (const x of s) {
      const v = x[k];
      if (v == null) continue;
      if (base == null) { base = v; continue; }
      if (Math.abs(v - base) < FLOW.levelPts) { pend = null; hold = 0; continue; }
      hold = v === pend ? hold + 1 : 1;
      pend = v;
      if (hold >= FLOW.levelHold) { out.push({ kind: 'shift', level: k.toUpperCase(), from: base, to: v, dir: Math.sign(v - base), t: x.t, at: x.spot }); base = v; pend = null; hold = 0; }
    }
  }
  let sign = 0, hold = 0;
  for (const x of s) {
    const g = Math.sign(x.net || 0);
    if (!g) continue;
    if (!sign) { sign = g; continue; }
    hold = g !== sign ? hold + 1 : 0;
    if (hold >= FLOW.levelHold) { sign = g; hold = 0; out.push({ kind: 'flip', dir: 0, to: g, t: x.t, at: x.spot }); }
  }
  return out.sort((a, b) => a.t - b.t);
}

// Move in the signal's direction outcomeMin after it was knowable; null if the session ended first.
function outcome(e, s) {
  const tgt = e.t + FLOW.outcomeMin * 6e4;
  if (!s.length || s[s.length - 1].t < tgt - 9e4) return null;
  const x = s.filter((y) => y.t <= tgt + 1e3 && num(y.spot)).pop();
  return x && tgt - x.t < 6 * 6e4 ? e.dir * (x.spot - e.at) : null;
}

// days: [{ date, snaps }] oldest first. Returns events per day plus each signal's own track record.
export function analyzeFlow(days, minOfDay) {
  const rec = { div: [], shift: [], ps: [] };
  const res = days.map(({ date, snaps }) => {
    const events = [...divergences(snaps), ...levelShifts(snaps)].sort((a, b) => a.t - b.t).map((e) => ({ ...e, out: e.dir ? outcome(e, snaps) : null }));
    for (const e of events) if (e.out != null && (e.kind === 'shift' || e.score >= FLOW.minScore)) rec[e.kind].push(e.out);
    const noon = snaps.find((x) => x.ps != null && minOfDay(x.t) >= 720 && minOfDay(x.t) < 780), end = snaps[snaps.length - 1];
    if (noon && end && minOfDay(end.t) >= 950) rec.ps.push(Math.abs(noon.spot - noon.ps) - Math.abs(end.spot - noon.ps)); // > 0: closed nearer the noon PS
    return { date, events };
  });
  const stat = (a, need) => {
    const hits = a.filter((v) => v > 0).length, rate = a.length ? hits / a.length : null, mean = a.length ? avg(a) : null;
    const needRate = 0.5 + (EARN.z * 0.5) / Math.sqrt(Math.max(a.length, need));
    return { n: a.length, hits, rate, avg: mean, need, needRate, earned: a.length >= need && rate >= needRate && mean > 0 };
  };
  return { days: res, stats: { div: stat(rec.div, EARN.event), shift: stat(rec.shift, EARN.event), ps: stat(rec.ps, EARN.ps) } };
}

// ---------- confluence votes (intraday horizon) ----------
// flow: /api/flow payload { live, last, events, stats }
export function flowSignals(flow, now = clock()) {
  const mk = (id, name) => ({ id, name, horizons: ['daily'], dir: {}, vol: {}, detail: '', na: false });
  const out = [mk('pcdiv', 'SPX P/C divergence'), mk('agng', 'SPX / ES AG-NG shift'), mk('ps', 'SPX power strike')];
  const [div, sh, ps] = out;
  if (!flow?.live || !flow.last || now - flow.last.t > 10 * 6e4) { for (const s of out) { s.na = true; s.detail = 'No live SPX flow (needs Schwab data during market hours).'; } return out; }
  const track = (k) => { const s = flow.stats[k]; return `${s.hits}/${s.n} right${s.earned ? '' : `; watching only until ${s.need}+ results at ${Math.round(s.needRate * 100)}%+`}`; };
  const fresh = (kind) => flow.events.filter((e) => e.kind === kind && now - e.t <= FLOW.freshMin * 6e4).pop();
  const vote = (s, key, dir, detail) => { s.detail = `${detail} (${track(key)})`; s.raw = dir; if (flow.stats[key].earned) s.dir = dir; else s.na = true; };
  const side = (d, v) => (d > 0 ? { bull: v, bear: -v } : { bear: v, bull: -v });
  const d = fresh('div');
  if (d && d.score >= FLOW.minScore) vote(div, 'div', side(d.dir, d.score >= 70 ? 1 : 0.75), `${d.dir > 0 ? 'Bullish' : 'Bearish'} divergence at ${d.swing.toFixed(0)}, conviction ${d.score} ${d.label}`);
  else vote(div, 'div', {}, 'No fresh divergence');
  const e = fresh('shift');
  if (e) vote(sh, 'shift', side(e.dir, 0.75), `${e.level} strike moved ${e.from} → ${e.to}`);
  else vote(sh, 'shift', {}, 'AG and NG strikes steady');
  const L = flow.last;
  if (L.ps == null) { ps.na = true; ps.detail = 'No power strike.'; } else {
    const near = Math.abs(L.spot - L.ps) <= 0.002 * L.spot;
    vote(ps, 'ps', L.psc >= 45 ? (near ? { range: 1, move: -0.5 } : side(L.ps - L.spot, 0.5)) : {}, `PS ${L.ps}, confidence ${L.psc}, ${(L.ps - L.spot).toFixed(0)} pts from spot`);
  }
  return out;
}
