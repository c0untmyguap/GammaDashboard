// Post-session learner: after each trading day the bot reviews its own decisions and tunes itself, within guardrails.
//
// 1. Decisions. At entry time the paper trader saves every candidate trade per horizon with its price, signals and the
//    gate that kept it out (data/decisions/YYYY-MM-DD.json). Days from before that are rebuilt from the archived 10:00
//    chain (fewer signals: no SPX/QQQ gamma, flow or Quant levels; marked "rebuilt", half weight).
// 2. Outcomes. Every candidate is walked through the archived SPY chains (every 30 min) to expiration at real mids, so
//    the bot sees what each trade it did NOT take would have done. The path is kept, so any exit plan can be replayed.
// 3. Gaps. Per decision: the taken trade vs the best one available, which gate held the better one back, and which
//    signals (counted or watch-only) pointed at it. Also feeds the outcomes into the bot's learned memory.
// 4. Updates. From all resolved outcomes it measures: signal edges, the wall veto, strategy family results and exit plans.
//    It changes at most LEARN.maxChanges knobs a session, one step each, only on LEARN.minN+ samples and t >= LEARN.t.
//    Each change is on probation: judged again on the next LEARN.probation samples and reverted if it does not hold.
//    Never changed: the gamma signals, the 6-confluence rule, the gamma veto, sizing and the reward floor.
// 5. Memory. Every idea (a proposed change) is kept with its history in data/learning/state.json. A reverted idea needs
//    more evidence next time; an idea that worked before and returns is recognized and needs less.
//    data/learning/journal.jsonl holds one entry per session: gaps, lessons, proposals, changes, recognitions.
import fs from 'node:fs';
import path from 'node:path';
import { readArchive } from './archive.mjs';
import { buildMarket } from './public/js/data.js';
import { withClock, expiryMs } from './public/js/math.js';
import * as Bot from './public/js/bot.js';
import { WATCH } from './public/js/confluence.js';
import { readJson, writeJson } from './safefile.mjs';

export const LEARN = {
  runAt: 17 * 60 + 10, // ET, after the trader's last check of the day (17:00) and the archive's bars (16:20)
  // Candidates from one session share its market move, so evidence is counted in SESSIONS (one decision = one horizon on
  // one day): every comparison is made inside a session first, then tested across sessions.
  minN: 12, // sessions with both sides of a comparison before any change
  t: 2, // evidence bar (t across sessions)
  minEdge: 0.05, // 5 points of average return on risk
  minExitGain: 0.02, // 2 points of average return on risk for an exit-plan step
  maxChanges: 2, // per session
  probation: 10, // sessions after a change before it is judged
  rebuiltWeight: 0.5,
  biasStep: 0.1, biasMax: 0.3,
  // gamma signals are the backbone (user rule): the learner reports on them but never demotes them
  frozen: new Set(['regime', 'flip', 'walls', 'stack', 'spx', 'spxloc', 'qqq', 'memory']),
  steps: { tp: [0.2, 0.3, 0.4, 0.5, 0.75, 1], slCredit: [1, 1.5, 2, null], slDebit: [0.4, 0.6, 0.8, null], timeExit: [0.5, 0.75, 0.9, null] },
};
const FEE = 0.65, SLIP = 0.02; // must match trader.mjs CFG.feePerContract / slipPerLeg
const HZ = ['daily', 'weekly', 'monthly'];
const HL = { daily: 'Intraday', weekly: 'Weekly', monthly: 'Monthly' };
const CREDIT_FAM = new Set(['creditVert', 'condor', 'bwb']);
const FLOW_IDS = new Set(['pcdiv', 'agng', 'ps']); // SPX flow signals earn their own vote in flow.js; not switched here
const GATE = { 'not-conviction': 'not enough confluences', 'wall-veto': 'the wall veto', 'no-quote': 'no quote', 'no-value': 'too small a target', 'low-reward': 'the 20% reward floor', budget: 'the risk budget', 'ranked-lower': 'ranking', 'max-open': 'the open-trade limit', eligible: 'ranking (rebuilt day)', unknown: '?' };

const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute, dow: p.weekday };
}
const dkey = (t, off) => new Date((t + (off || 0)) * 1000).toISOString().slice(0, 10);
const pct = (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(0)}%`;
const BASE_WATCH = new Set(WATCH);
const BASE_BY = Object.fromEntries(Object.entries(Bot.PROFILES).map(([k, p]) => [k, JSON.parse(JSON.stringify(p.by || {}))]));

// ---------- statistics (weighted) ----------
function wstats(xs) { // xs: [value, weight]
  let w = 0, m = 0;
  for (const [v, k] of xs) { w += k; m += k * v; }
  if (!w) return { n: 0, w: 0, mean: 0, var: 0 };
  m /= w;
  let s = 0;
  for (const [v, k] of xs) s += k * (v - m) ** 2;
  return { n: xs.length, w, mean: m, var: xs.length > 1 ? s / w * (xs.length / (xs.length - 1)) : 0 };
}
function paired(d) { const S = wstats(d); return { effect: S.mean, t: S.n > 1 ? S.mean / (Math.sqrt(S.var / S.n) || 1e-9) : 0, n: S.n }; }
const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sessOf = (x) => `${x.r.date}|${x.r.h}`;
// Per session: mean return on risk of group A minus group B (sessions with both); then the mean and t across sessions.
function bySession(rows, inA, inB) {
  const m = new Map();
  for (const x of rows) {
    const a = inA(x), b = !a && inB(x);
    if (!a && !b) continue;
    const g = m.get(sessOf(x)) || { a: [], b: [], w: x.w };
    (a ? g.a : g.b).push(x.o.ror);
    m.set(sessOf(x), g);
  }
  return paired([...m.values()].filter((g) => g.a.length && g.b.length).map((g) => [avg(g.a) - avg(g.b), g.w]));
}
const flip = (m) => ({ ...m, effect: -m.effect, t: -m.t });

// ---------- outcomes ----------
const slipLot = (legs) => legs.reduce((a, l) => a + (l.type === 'S' ? 0 : SLIP * 100 * l.qty), 0);
const sgn = (l) => (l.action === 'buy' ? 1 : -1);
function legMid(mkt, l) {
  if (l.type === 'S') return mkt.spot;
  const o = mkt.byExp.get(l.exp) && (l.type === 'C' ? mkt.byExp.get(l.exp).calls : mkt.byExp.get(l.exp).puts).get(l.k);
  return o && o.mid > 0 ? o.mid : null;
}
function valueAt(mkt, legs) {
  let v = 0;
  for (const l of legs) { const m = legMid(mkt, l); if (m == null) return null; v += sgn(l) * l.qty * (l.type === 'S' ? 1 : 100) * m; }
  return v;
}
// P/L per lot of a candidate under an exit plan, replayed on its saved path (30-minute marks) and settlement.
export function outcome(rec, plan) {
  const fees = rec.n * FEE * 2;
  const probe = { t: { id: rec.id }, cost: rec.costLot, st: { maxProfit: rec.maxProfitLot, unlimitedUp: rec.unlimitedUp }, risk: rec.riskLot, horizon: rec.h };
  const x = plan || Bot.exitPlan(rec.id, rec.costLot, rec.h);
  for (const [el, v] of rec.path) {
    const why = Bot.exitHit(probe, v - rec.costLot, fees, el, x);
    if (why) { const pl = v - slipLot(rec.legs) - rec.costLot - fees; return { pl, ror: pl / rec.riskLot, why, el }; }
  }
  if (rec.final == null) return null;
  const pl = rec.final - rec.costLot - rec.n * FEE - (rec.settleFees || 0);
  return { pl, ror: pl / rec.riskLot, why: 'expiration', el: 1 };
}

export function startLearner({ dir, getCandles, trader, log = (m) => console.log(`[learn] ${m}`) }) {
  const root = path.join(dir, 'learning');
  const files = { state: path.join(root, 'state.json'), outcomes: path.join(root, 'outcomes.json'), journal: path.join(root, 'journal.jsonl') };
  fs.mkdirSync(root, { recursive: true });
  let S = readJson(files.state) || { names: {}, processed: {}, overrides: { count: [], watch: [], wallVeto: false, bias: {}, exits: {} }, changes: [], ideas: {} };
  S.names ||= {};
  let O = readJson(files.outcomes) || {};
  let busy = false, lastTry = 0, msg = 'First learning pass runs after the next session (17:10 ET).';
  apply();

  // ---------- overrides ----------
  function apply() {
    const ov = S.overrides;
    WATCH.clear();
    for (const id of BASE_WATCH) WATCH.add(id);
    for (const id of ov.count) WATCH.delete(id);
    for (const id of ov.watch) WATCH.add(id);
    trader.CFG.rules.wallVeto = !!ov.wallVeto;
    for (const k of Object.keys(trader.CFG.familyBias)) delete trader.CFG.familyBias[k];
    Object.assign(trader.CFG.familyBias, ov.bias);
    for (const [fam, p] of Object.entries(Bot.PROFILES)) {
      p.by = JSON.parse(JSON.stringify(BASE_BY[fam]));
      for (const [h, x] of Object.entries(ov.exits[fam] || {})) p.by[h] = { ...(p.by[h] || {}), ...x };
    }
  }
  const planOf = (fam, h) => { const p = Bot.PROFILES[fam]; return { tp: p.tp, sl: p.sl, timeExit: p.timeExit, ...(p.by?.[h] || {}) }; };

  // ---------- archive access ----------
  const archDays = () => { try { return fs.readdirSync(path.join(dir, 'archive')).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort(); } catch { return []; } };
  const snapFiles = (d) => { try { return fs.readdirSync(path.join(dir, 'archive', d)).filter((f) => /^SPY-\d{4}\.json\.gz$/.test(f)).sort(); } catch { return []; } };
  const mkCache = new Map();
  function snapshots(d) { // [{ms, mkt}] for one day, oldest first
    if (mkCache.has(d)) return mkCache.get(d);
    const out = [];
    for (const f of snapFiles(d)) {
      try { const a = readArchive(dir, d, f); out.push({ ms: a.savedAt, mkt: withClock(a.savedAt, () => buildMarket(a.chain)) }); } catch { /* damaged snapshot: skip */ }
    }
    mkCache.set(d, out);
    return out;
  }
  const bars = (d) => { try { return readArchive(dir, d, 'bars.json.gz'); } catch { return null; } };

  // ---------- 1. decisions ----------
  async function decisionsFor(d, daily, vix) {
    let live = {};
    try { live = readJson(path.join(dir, 'decisions', `${d}.json`)) || {}; } catch { /* rebuild below */ }
    const out = { ...live };
    const first = snapFiles(d).find((f) => { const m = +f.slice(4, 6) * 60 + +f.slice(6, 8); return m >= 585 && m <= 660; }); // a morning chain only
    if (HZ.every((h) => out[h]) || !first) return out;
    // rebuild the missing horizons from the first archived chain of the day
    const a = readArchive(dir, d, first);
    const prev = archDays().filter((x) => x < d).slice(-4);
    const i5 = { gmtoffset: 0, candles: [] };
    for (const x of [...prev, d]) {
      const b = bars(x)?.bars?.SPY?.['5m'];
      if (b?.candles) { i5.gmtoffset = b.gmtoffset || 0; i5.candles.push(...b.candles.filter((k) => (k.time + 300) * 1000 <= a.savedAt)); }
    }
    const before = (c) => c && { ...c, candles: c.candles.filter((k) => dkey(k.time, c.gmtoffset) < d) };
    const bundle = { raw: a.chain, i5: i5.candles.length ? i5 : null, d1: before(daily), vx: before(vix), quant: null, spx: null, es: null, qqq: null, flow: null };
    const acct = trader.snapshot().state;
    for (const h of HZ) {
      if (out[h]) continue;
      const pos = [...acct.positions, ...acct.closed].find((p) => p.id === `${d}-${h}`);
      try { const r = trader.rebuildDecision(bundle, h, a.savedAt, pos?.strat ?? null); if (r) out[h] = r; } catch (e) { log(`Could not rebuild the ${d} ${h} decision: ${e.message}`); }
    }
    return out;
  }

  // ---------- 2. outcomes ----------
  function addDecision(dec) {
    Object.assign(S.names, dec.names || {});
    for (const c of dec.cands) {
      const key = `${dec.date}|${dec.h}|${c.id}`;
      if (O[key]) continue;
      O[key] = { key, ...c, date: dec.date, h: dec.h, at: dec.at, ctxKey: dec.ctxKey, regime: dec.regime, rebuilt: !!dec.rebuilt, taken: c.gate === 'taken', path: [], walked: null, final: null, resolved: false };
    }
  }
  function advance(today, closeOf) {
    const days = archDays().filter((d) => d <= today);
    const newly = [];
    for (const rec of Object.values(O)) {
      if (rec.resolved || rec.dropped) continue;
      const expDate = new Date(rec.expMs).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      for (const d of days.filter((x) => x >= rec.date && x <= expDate && (!rec.walked || x > rec.walked))) {
        for (const s of snapshots(d)) {
          if (s.ms <= rec.at || s.ms > rec.expMs) continue;
          const v = valueAt(s.mkt, rec.legs);
          if (v != null) rec.path.push([+((s.ms - rec.at) / (rec.expMs - rec.at)).toFixed(4), +v.toFixed(2)]);
        }
        rec.walked = d;
      }
      if (rec.walked !== expDate) { if (expDate < today && !days.includes(expDate)) rec.walked = expDate; else continue; } // a day with no archive: settle anyway
      const px = closeOf(expDate);
      if (px == null) continue;
      // expiring legs settle at intrinsic; later-dated legs (diagonals, calendars) at the last mid of the expiration day
      const last = snapshots(expDate).at(-1);
      let v = 0, later = 0, ok = true;
      for (const l of rec.legs) {
        if (l.type === 'S') { v += sgn(l) * l.qty * px; continue; }
        if (expiryMs(l.exp) <= rec.expMs) { v += sgn(l) * l.qty * 100 * (l.type === 'C' ? Math.max(px - l.k, 0) : Math.max(l.k - px, 0)); continue; }
        const m = last && legMid(last.mkt, l);
        if (m == null) { ok = false; break; }
        v += sgn(l) * l.qty * 100 * m - SLIP * 100 * l.qty;
        later += l.qty;
      }
      if (!ok) { if (Date.parse(today) - Date.parse(expDate) > 5 * 864e5) rec.dropped = true; continue; } // no quote for a later leg
      rec.final = +v.toFixed(2);
      rec.settleFees = later * FEE;
      rec.resolved = true;
      rec.resolvedOn = today;
      newly.push(rec);
    }
    return newly;
  }

  // ---------- 3. gaps ----------
  function gaps(newly) {
    const groups = new Map();
    for (const r of newly) { const k = `${r.date}|${r.h}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
    const lines = [];
    for (const [k, all] of groups) {
      const [d, h] = k.split('|');
      const recs = Object.values(O).filter((r) => r.date === d && r.h === h && r.resolved).map((r) => ({ r, o: outcome(r) })).filter((x) => x.o);
      if (!recs.length) continue;
      recs.sort((a, b) => b.o.ror - a.o.ror);
      const best = recs[0], taken = recs.find((x) => x.r.taken), tag = `${HL[h]} ${d}${recs[0].r.rebuilt ? ' (rebuilt)' : ''}`;
      const nm = (ids) => ids.map((id) => S.names[id] || id).join(', ');
      const better = (x) => {
        const add = nm(x.r.conf.filter((s) => !(taken?.r.conf || []).includes(s)));
        const warn = nm(taken?.r.conflict || []);
        const wpro = nm(x.r.wconf.filter((s) => !(taken?.r.wconf || []).includes(s)));
        const t = [add ? `It had ${add} for it` : '', taken && warn ? `the taken trade had ${warn} against it` : '', wpro ? `watch-only ${wpro} favored it` : ''].filter(Boolean).join('; ');
        return t ? t[0].toUpperCase() + t.slice(1) : '';
      };
      if (taken) {
        if (best === taken) lines.push(`${tag}: took ${taken.r.name}, the best of ${recs.length} candidates (${pct(taken.o.ror)} on risk, ${taken.o.why}).`);
        else {
          const elig = recs.find((x) => ['eligible', 'ranked-lower', 'budget'].includes(x.r.gate));
          lines.push(`${tag}: took ${taken.r.name} (${pct(taken.o.ror)}, ${taken.o.why}); best was ${best.r.name} (${pct(best.o.ror)}), held back by ${GATE[best.r.gate] ?? best.r.gate}${best.r.gate === 'not-conviction' ? ` (${best.r.conf.length} confluences)` : ''}. ${better(best)}.`
            + (elig && elig !== best && elig.o.ror > taken.o.ror ? ` Among trades that passed every gate, ${elig.r.name} did best (${pct(elig.o.ror)}).` : ''));
        }
      } else if (best.o.ror > 0.1) {
        lines.push(`${tag}: stood aside; ${best.r.name} would have made ${pct(best.o.ror)} on risk but was held back by ${GATE[best.r.gate] ?? best.r.gate}${best.r.gate === 'not-conviction' ? ` (${best.r.conf.length} confluences)` : ''}. ${better(best)}.`);
      } else lines.push(`${tag}: stood aside, and no candidate made more than ${pct(best.o.ror)}: right call.`);
    }
    return lines.map((l) => l.replace(/\. \.$/, '.').replace(/ \.$/, ''));
  }
  // what each gate kept out, across everything resolved (is each gate earning its keep?)
  function gateReport(rows) {
    const g = {};
    for (const x of rows) { const k = x.r.gate; (g[k] ||= []).push([x.o.ror, x.w]); }
    return Object.fromEntries(Object.entries(g).map(([k, v]) => { const s = wstats(v); return [k, { n: s.n, avgRor: +s.mean.toFixed(4) }]; }));
  }

  // ---------- 4. evidence ----------
  // A measure returns {effect, t, n}: n = sessions; positive effect = the change helps.
  const measures = {
    count: (rows, id) => bySession(rows, (x) => x.r.wconf.includes(id), (x) => x.r.wconflict.includes(id)),
    watch: (rows, id) => flip(bySession(rows, (x) => x.r.conf.includes(id), (x) => x.r.conflict.includes(id))),
    wallOn: (rows) => flip(bySession(rows.filter((x) => x.r.bias === 'bull' || x.r.bias === 'bear'), (x) => !!x.r.wall, () => true)),
    bias: (rows, fam, h, dir) => { const m = bySession(rows.filter((x) => x.r.h === h), (x) => x.r.fam === fam, () => true); return dir > 0 ? m : flip(m); },
    exit: (rows, fam, h, plan, base) => {
      const m = new Map();
      for (const x of rows) {
        if (x.r.fam !== fam || x.r.h !== h) continue;
        const a = outcome(x.r, plan), b = outcome(x.r, base);
        if (!a || !b) continue;
        const g = m.get(sessOf(x)) || { d: [], w: x.w };
        g.d.push(a.ror - b.ror);
        m.set(sessOf(x), g);
      }
      return paired([...m.values()].map((g) => [avg(g.d), g.w]));
    },
  };
  const ideaBar = (key) => {
    const i = S.ideas[key];
    if (!i) return { bar: LEARN.t, note: '' };
    if (i.status === 'reverted') return { bar: LEARN.t + 0.5 * i.reverts, note: `reverted before (${i.reverts}×): needs t ≥ ${(LEARN.t + 0.5 * i.reverts).toFixed(1)}` };
    if (i.status === 'retired' && i.kept) return { bar: Math.max(1.5, LEARN.t - 0.5), recognized: true, note: `worked before (applied ${i.appliedOn}, kept through probation): recognized, needs t ≥ ${Math.max(1.5, LEARN.t - 0.5)}` };
    return { bar: LEARN.t, note: i.history.length ? `seen ${i.history.length} time(s) since ${i.firstSeen}` : '' };
  };
  function proposals(rows) {
    const out = [], ov = S.overrides;
    const sigIds = new Set(rows.flatMap((x) => [...x.r.conf, ...x.r.conflict, ...x.r.wconf, ...x.r.wconflict]));
    for (const id of sigIds) {
      if (WATCH.has(id) && !LEARN.frozen.has(id)) out.push({ knob: `signal:${id}`, key: `signal:${id}:count`, kind: 'count', args: [id], desc: `count ${id} as a confluence (it is watch-only)`, ...measures.count(rows, id), apply: () => { ov.watch = ov.watch.filter((x) => x !== id); if (BASE_WATCH.has(id)) ov.count.push(id); }, undo: () => { ov.count = ov.count.filter((x) => x !== id); if (!BASE_WATCH.has(id)) ov.watch.push(id); } });
      if (!WATCH.has(id) && !LEARN.frozen.has(id) && !FLOW_IDS.has(id)) out.push({ knob: `signal:${id}`, key: `signal:${id}:watch`, kind: 'watch', args: [id], desc: `make ${id} watch-only (stop counting it)`, ...measures.watch(rows, id), apply: () => { ov.count = ov.count.filter((x) => x !== id); if (!BASE_WATCH.has(id)) ov.watch.push(id); }, undo: () => { ov.watch = ov.watch.filter((x) => x !== id); if (BASE_WATCH.has(id)) ov.count.push(id); } });
    }
    if (!ov.wallVeto) out.push({ knob: 'veto:walls', key: 'veto:walls:on', kind: 'wallOn', args: [], desc: 'enforce the wall veto', ...measures.wallOn(rows), apply: () => { ov.wallVeto = true; }, undo: () => { ov.wallVeto = false; } });
    else out.push({ knob: 'veto:walls', key: 'veto:walls:off', kind: 'wallOff', args: [], desc: 'stop enforcing the wall veto', ...flip(measures.wallOn(rows)), apply: () => { ov.wallVeto = false; }, undo: () => { ov.wallVeto = true; } });
    for (const fam of Object.keys(Bot.PROFILES)) for (const h of HZ) {
      const cur = ov.bias[`${fam} ${h}`] || 0;
      for (const dir of [1, -1]) {
        const next = +(cur + dir * LEARN.biasStep).toFixed(2);
        if (Math.abs(next) > LEARN.biasMax + 1e-9) continue;
        out.push({ knob: `bias:${fam}:${h}`, key: `bias:${fam}:${h}:${dir > 0 ? 'up' : 'down'}`, kind: 'bias', args: [fam, h, dir], desc: `${dir > 0 ? 'favor' : 'disfavor'} ${Bot.PROFILES[fam].label.toLowerCase()} (${h}) in the ranking: ${cur} → ${next}`, ...measures.bias(rows, fam, h, dir), apply: () => { if (next) ov.bias[`${fam} ${h}`] = next; else delete ov.bias[`${fam} ${h}`]; }, undo: () => { if (cur) ov.bias[`${fam} ${h}`] = cur; else delete ov.bias[`${fam} ${h}`]; } });
      }
      // exit plan: one notch on one field
      const base = planOf(fam, h), credit = CREDIT_FAM.has(fam);
      const fields = { tp: LEARN.steps.tp, sl: credit ? LEARN.steps.slCredit : LEARN.steps.slDebit, timeExit: LEARN.steps.timeExit };
      for (const [f, list] of Object.entries(fields)) {
        const i = list.indexOf(base[f]);
        if (i < 0) continue;
        for (const j of [i - 1, i + 1]) {
          if (j < 0 || j >= list.length) continue;
          const plan = { ...base, [f]: list[j] };
          const prevOv = JSON.parse(JSON.stringify(ov.exits[fam]?.[h] || null));
          out.push({ knob: `exit:${fam}:${h}`, key: `exit:${fam}:${h}:${f}=${list[j]}`, kind: 'exit', args: [fam, h, plan, base], minEffect: LEARN.minExitGain, desc: `${Bot.PROFILES[fam].label.toLowerCase()} (${h}) exit: ${f} ${base[f]} → ${list[j]}`, ...measures.exit(rows, fam, h, plan, base),
            apply: () => { ((ov.exits[fam] ||= {})[h] ||= {})[f] = list[j]; }, undo: () => { if (prevOv) (ov.exits[fam] ||= {})[h] = prevOv; else if (ov.exits[fam]) delete ov.exits[fam][h]; } });
        }
      }
    }
    return out;
  }
  const remeasure = (c, rows) => {
    if (c.kind === 'exit') { const [fam, h, plan, base] = c.args; return measures.exit(rows, fam, h, plan, base); }
    if (c.kind === 'wallOff') return flip(measures.wallOn(rows));
    return measures[c.kind](rows, ...c.args);
  };

  // ---------- 5. memory + changes ----------
  function idea(key, desc, date, ev, action) {
    const i = (S.ideas[key] ||= { key, desc, firstSeen: date, history: [], status: 'seen', reverts: 0 });
    i.desc = desc;
    i.history.push({ date, action, effect: +ev.effect.toFixed(4), t: +ev.t.toFixed(2), n: ev.n });
    if (i.history.length > 60) i.history.splice(0, i.history.length - 60);
    return i;
  }
  function learnDay(today, newly) {
    const all = Object.values(O).filter((r) => r.resolved).map((r) => ({ r, o: outcome(r), w: r.rebuilt ? LEARN.rebuiltWeight : 1 })).filter((x) => x.o);
    const J = { date: today, at: Date.now(), resolved: newly.length, totalResolved: all.length, gaps: gaps(newly), gates: gateReport(all), lessons: [], proposals: [], applied: [], reverted: [], kept: [], recognized: [] };
    // feed the bot's memory with what the trades it did not take would have done (taken trades already learned live)
    for (const r of newly) { if (r.taken) continue; const o = outcome(r); if (o) Bot.learnFrom(r.ctxKey, r.id, o.pl, r.riskLot, r.rebuilt ? 0.5 : 1); }

    // probation of earlier changes
    for (const c of S.changes.filter((x) => x.status === 'probation')) {
      const m = remeasure(c, all.filter((x) => x.r.date > c.date)); // only samples from after the change
      if (m.n < LEARN.probation) continue;
      const i = S.ideas[c.key];
      if (m.effect < 0 && (m.t <= -1 || m.n >= 3 * LEARN.probation)) {
        rollback(c);
        c.status = 'reverted'; c.judged = today; c.post = { effect: m.effect, t: m.t, n: m.n };
        if (i) { i.status = 'reverted'; i.reverts++; }
        J.reverted.push(`${c.desc}: over ${m.n} sessions since, it changed return on risk by ${pct(m.effect)} (t ${m.t.toFixed(1)}), so it was undone.`);
      } else if (m.effect >= 0) {
        c.status = 'kept'; c.judged = today; c.post = { effect: m.effect, t: m.t, n: m.n };
        if (i) { i.status = 'kept'; i.kept = true; }
        J.kept.push(`${c.desc}: held up over ${m.n} new sessions (${pct(m.effect)} on risk).`);
      }
    }

    // new proposals, strongest first
    const props = proposals(all);
    const busyKnobs = new Set(S.changes.filter((x) => x.status === 'probation').map((x) => x.knob));
    const ready = [];
    for (const p of props) {
      if (p.n < LEARN.minN || !(p.effect > 0)) continue;
      const b = ideaBar(p.key);
      const strong = p.t >= b.bar && p.effect >= (p.minEffect ?? LEARN.minEdge);
      if (p.t >= 1.5) { idea(p.key, p.desc, today, p, strong ? 'proposed' : 'watching'); J.proposals.push(`${p.desc}: ${pct(p.effect)} on risk, t ${p.t.toFixed(1)}, ${p.n} sessions${b.note ? ` — ${b.note}` : ''}${strong ? '' : ' (not enough yet)'}.`); }
      if (strong && !busyKnobs.has(p.knob)) ready.push({ ...p, recognized: b.recognized });
    }
    ready.sort((a, b) => b.t - a.t);
    const used = new Set();
    for (const p of ready) {
      if (J.applied.length >= LEARN.maxChanges) break;
      if (used.has(p.knob)) continue;
      used.add(p.knob);
      // an opposite change still in force on this knob is retired first
      for (const c of S.changes.filter((x) => x.knob === p.knob && x.status === 'kept' && !x.retired)) { c.retired = today; const i = S.ideas[c.key]; if (i) i.status = 'retired'; }
      p.apply();
      const i = idea(p.key, p.desc, today, p, 'applied');
      i.status = 'probation'; i.appliedOn = today;
      S.changes.push({ id: `${today}:${p.key}`, date: today, knob: p.knob, key: p.key, kind: p.kind, args: p.args, desc: p.desc, evidence: { effect: p.effect, t: p.t, n: p.n }, status: 'probation' });
      undoers.set(`${today}:${p.key}`, p.undo);
      if (p.recognized) J.recognized.push(`${p.desc}: an idea that worked before (first seen ${i.firstSeen}), applied again on lighter evidence.`);
      J.applied.push(`${p.desc} (${pct(p.effect)} on risk, t ${p.t.toFixed(1)}, over ${p.n} sessions).`);
    }
    apply();

    // plain-language lessons
    const gr = J.gates;
    const taken = gr.taken, blocked = Object.entries(gr).filter(([k]) => k !== 'taken' && gr[k].n >= 10);
    for (const [k, v] of blocked) if (taken?.n >= 10 && v.avgRor > taken.avgRor + 0.05) J.lessons.push(`Trades kept out by ${GATE[k] ?? k} averaged ${pct(v.avgRor)} on risk vs ${pct(taken.avgRor)} for the trades taken (${v.n} vs ${taken.n}): that gate may be filtering out better trades.`);
    const nSess = new Set(all.map(sessOf)).size;
    if (!J.applied.length && !J.reverted.length) J.lessons.push(nSess < LEARN.minN ? `Still collecting: ${nSess} resolved sessions so far; a change needs ${LEARN.minN}+ sessions of evidence.` : 'No change cleared the evidence bar today.');
    return J;
  }
  const undoers = new Map(); // in-memory undo for changes made this run; older ones are undone from their kind/args
  function rollback(c) {
    const u = undoers.get(c.id);
    if (u) { u(); return; }
    const ov = S.overrides;
    if (c.kind === 'count') { const [id] = c.args; ov.count = ov.count.filter((x) => x !== id); if (!BASE_WATCH.has(id)) ov.watch.push(id); }
    else if (c.kind === 'watch') { const [id] = c.args; ov.watch = ov.watch.filter((x) => x !== id); if (BASE_WATCH.has(id)) ov.count.push(id); }
    else if (c.kind === 'wallOn') ov.wallVeto = false;
    else if (c.kind === 'wallOff') ov.wallVeto = true;
    else if (c.kind === 'bias') { const [fam, h, dir] = c.args; const k = `${fam} ${h}`, v = +((ov.bias[k] || 0) - dir * LEARN.biasStep).toFixed(2); if (v) ov.bias[k] = v; else delete ov.bias[k]; }
    else if (c.kind === 'exit') { const [fam, h, , base] = c.args; (ov.exits[fam] ||= {})[h] = { ...(ov.exits[fam][h] || {}), tp: base.tp, sl: base.sl, timeExit: base.timeExit }; }
    apply();
  }

  // ---------- run ----------
  async function run(force = false) {
    if (busy) return null;
    busy = true; lastTry = Date.now();
    try {
      const now = et();
      const [daily, vix] = await Promise.all([getCandles('SPY', '1d'), getCandles('^VIX', '1d')]);
      const closes = new Map(daily.candles.map((c) => [dkey(c.time, daily.gmtoffset), c.close]));
      const barClose = (d) => { const c = bars(d)?.bars?.SPY?.['5m']?.candles; return c?.length ? c.at(-1).close : null; }; // archived at 16:20
      const closeOf = (d) => (d < now.date || now.hm >= 16 * 60 + 5 ? closes.get(d) ?? barClose(d) : null);
      const todo = archDays().filter((d) => !S.processed[d] && (d < now.date || now.hm >= LEARN.runAt || force) && fs.existsSync(path.join(dir, 'archive', d, 'bars.json.gz')));
      if (!todo.length) return null;
      const entries = [];
      for (const d of todo) {
        const decs = await decisionsFor(d, daily, vix);
        for (const h of HZ) if (decs[h]) addDecision(decs[h]);
        const newly = advance(d, closeOf);
        const J = learnDay(d, newly);
        S.processed[d] = true;
        fs.appendFileSync(files.journal, `${JSON.stringify(J)}\n`);
        entries.push(J);
        writeJson(files.outcomes, O);
        writeJson(files.state, S);
      }
      mkCache.clear();
      trader.persist?.();
      const J = entries.at(-1);
      msg = `Learned from ${todo.length} session(s) through ${J.date}: ${J.totalResolved} resolved candidates, ${entries.reduce((a, e) => a + e.applied.length, 0)} change(s), ${entries.reduce((a, e) => a + e.reverted.length, 0)} reverted.`;
      log(msg);
      for (const e of entries) for (const line of [...e.applied.map((x) => `applied: ${x}`), ...e.reverted.map((x) => `reverted: ${x}`), ...e.recognized.map((x) => `recognized: ${x}`)]) log(`${e.date} ${line}`);
      return entries;
    } catch (e) {
      msg = `Learning pass failed: ${e.message}`;
      console.error(`[learn] ${msg}`, e.stack);
      return null;
    } finally { busy = false; }
  }

  function status() {
    let journal = [];
    try { journal = fs.readFileSync(files.journal, 'utf8').trim().split('\n').filter(Boolean).slice(-30).map((l) => JSON.parse(l)).reverse(); } catch { /* none yet */ }
    const resolved = Object.values(O).filter((r) => r.resolved).length;
    return { msg, cfg: { ...LEARN, frozen: [...LEARN.frozen] }, overrides: S.overrides, changes: S.changes.slice(-40).reverse(), ideas: Object.values(S.ideas).sort((a, b) => (b.history.at(-1)?.date || '').localeCompare(a.history.at(-1)?.date || '')).slice(0, 60), journal, outcomes: { total: Object.keys(O).length, resolved } };
  }

  setInterval(() => { if (Date.now() - lastTry > 10 * 60e3) run(); }, 60e3);
  setTimeout(() => run(), 30e3);
  return { run, status };
}
