// Post-session learner: after each trading day the bot reviews its own decisions and tunes itself, within guardrails.
//
// 1. Decisions. At entry time the paper trader saves every candidate trade per horizon with its price, signals and the
//    gate that kept it out (data/decisions/YYYY-MM-DD.json). Days without a record are rebuilt from the archive with every
//    signal the bot uses: the morning SPY chain, SPX / QQQ chains (and /ES = SPX + the ES-SPX basis from archived bars),
//    the SPX flow recorded up to that moment, Quant levels from the prior session's chain, and the daily bars before it.
// 2. Outcomes. Every candidate is walked through the archived SPY chains (every 30 min) to expiration at real mids, so
//    the bot sees what each trade it did NOT take would have done. The path is kept, so any exit plan can be replayed.
// 3. Gaps. Per decision: the taken trade vs the best one available, which gate held the better one back, and which
//    signals (counted or watch-only) pointed at it. Also feeds the outcomes into the bot's learned memory.
// 4. Updates. From all resolved outcomes it measures: signal edges, the wall veto, strategy family results, exit plans and
//    the confluence range (min / max confluences) that works for each strategy family and horizon (days to expiration).
//    Evidence is counted in trading DAYS: comparisons are made inside each decision, averaged over the day's horizons
//    (they share one market move), then tested across days. It changes at most LEARN.maxChanges knobs a session, one step
//    each, only on LEARN.minN+ days and t >= LEARN.t. Each change is on probation for LEARN.probation days and reverted
//    if it does not hold. Never changed: the gamma signals, the gamma veto, sizing and the reward floor.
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
import { analyzeFlow } from './public/js/flow.js';
import { gammaOf, esChainOf, basisOf } from './gamma.mjs';
import { makeQuant } from './quant.mjs';
import { makePrior } from './prior.mjs';
import { readJson, writeJson } from './safefile.mjs';

export const LEARN = {
  runAt: 17 * 60 + 10, // ET, after the trader's last check of the day (17:00) and the archive's bars (16:20)
  // Candidates from one day share its market move (all three horizons too), so evidence is counted in trading DAYS.
  minN: 12, // days with both sides of a comparison before any change
  t: 2, // evidence bar (t across days)
  minEdge: 0.05, // 5 points of average return on risk
  minExitGain: 0.02, // 2 points of average return on risk for an exit-plan step
  maxChanges: 2, // per session
  probation: 10, // days after a change before it is judged
  rebuiltWeight: 1, // rebuilt days now see every signal the bot sees (only the account-dependent gates are unknown)
  biasStep: 0.1, biasMax: 0.3,
  conf: { lo: [3, 8], def: 6 }, // learnable minimum confluences per family and horizon (default = the 6-confluence rule)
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
// Per decision (one horizon on one day): a value from its candidates; then averaged over the day's horizons, so each
// trading day is one observation; then the mean and t across days.
function byDay(rows, valueOf) {
  const dec = new Map();
  for (const x of rows) { const k = sessOf(x); if (!dec.has(k)) dec.set(k, []); dec.get(k).push(x); }
  const days = new Map();
  for (const xs of dec.values()) {
    const v = valueOf(xs);
    if (v == null) continue;
    const d = xs[0].r.date, g = days.get(d) || { v: [], w: xs[0].w };
    g.v.push(v);
    days.set(d, g);
  }
  return paired([...days.values()].map((g) => [avg(g.v), g.w]));
}
// Mean return on risk of group A minus group B, inside each decision that has both.
function bySession(rows, inA, inB) {
  return byDay(rows, (xs) => {
    const a = xs.filter(inA), b = xs.filter((x) => !inA(x) && inB(x));
    return a.length && b.length ? avg(a.map((x) => x.o.ror)) - avg(b.map((x) => x.o.ror)) : null;
  });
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
  let S = readJson(files.state) || { names: {}, processed: {}, overrides: { count: [], watch: [], wallVeto: false, bias: {}, exits: {}, conf: {} }, changes: [], ideas: {} };
  S.names ||= {};
  S.overrides.conf ||= {};
  let O = readJson(files.outcomes) || {};
  // v2: rebuilt days now carry every signal the bot reads, so earlier (thinner) rebuilds are redone once. Outcomes the
  // bot's memory already learned from are remembered in S.fed so they are not counted twice.
  if (!S.v2) {
    S.fed = Object.values(O).filter((r) => r.resolved && !r.taken).map((r) => r.key);
    for (const [k, r] of Object.entries(O)) if (r.rebuilt) delete O[k];
    S.processed = {};
    try { if (fs.existsSync(files.journal)) fs.renameSync(files.journal, path.join(root, 'journal-v1.jsonl')); } catch { /* keep it */ }
    S.v2 = true;
  }
  const fed = new Set(S.fed || []);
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
    for (const k of Object.keys(trader.CFG.confBy)) delete trader.CFG.confBy[k];
    Object.assign(trader.CFG.confBy, ov.conf);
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
  const prior = makePrior({ dir });
  // SPX flow as the flow recorder would have reported it at `at`: earlier days in full, the day itself up to `at`.
  function flowAsOf(d, at) {
    const root = path.join(dir, 'flow');
    let files = [];
    try { files = fs.readdirSync(root).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) <= d).sort(); } catch { return null; }
    const list = files.map((f) => {
      const date = f.slice(0, 10);
      const snaps = fs.readFileSync(path.join(root, f), 'utf8').split('\n').flatMap((l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } });
      return { date, snaps: date < d ? snaps : snaps.filter((x) => x.t <= at) };
    });
    const res = analyzeFlow(list, (t) => et(t).hm);
    const last = list.find((x) => x.date === d)?.snaps.at(-1) || null;
    return { live: Boolean(last) && at - last.t < 10 * 60e3, last, events: res.days.find((x) => x.date === d)?.events || [], stats: res.stats };
  }
  // A data source for trader.gather() that serves what the live feeds served at `at` on day d, from the archive.
  function archiveSource(d, slotFile, a, daily, vix) {
    const at = a.savedAt, slot = slotFile.slice(4, 8);
    const chain = (sym) => { try { return readArchive(dir, d, `${sym}-${slot}.json.gz`).chain; } catch { return null; } };
    const spx = chain('SPX'), qqq = chain('QQQ'), bd = bars(d)?.bars;
    const done = (c) => c?.candles && { ...c, candles: c.candles.filter((k) => (k.time + 300) * 1000 <= at) }; // closed 5-minute bars only
    const b = bd?.ES?.['5m']?.candles && bd?.SPX?.['5m']?.candles ? basisOf(done(bd.ES['5m']), done(bd.SPX['5m'])) : null;
    const gam = withClock(at, () => ({ SPY: gammaOf(a.chain), SPX: spx && gammaOf(spx), QQQ: qqq && gammaOf(qqq), ES: spx && b ? gammaOf(esChainOf(spx, b.basis, b.es)) : null }));
    const getGamma = async (sym) => { if (!gam[sym]) throw new Error(`No archived ${sym} chain at ${slot}`); return gam[sym]; };
    const prev = archDays().filter((x) => x < d).slice(-4);
    const i5 = { gmtoffset: 0, candles: [] };
    if (bd?.SPY?.['5m']?.candles?.length) { // without the day's own bars, older bars would describe the wrong session
      for (const x of [...prev, d]) {
        const c = bars(x)?.bars?.SPY?.['5m'];
        if (c?.candles) { i5.gmtoffset = c.gmtoffset || 0; i5.candles.push(...done(c).candles); }
      }
    }
    const before = (c) => c && { ...c, candles: c.candles.filter((k) => dkey(k.time, c.gmtoffset) < d) };
    const quant = makeQuant({ dir, getGamma });
    return {
      getChain: async () => a.chain,
      getCandles: async (sym, tf) => {
        if (sym === 'SPY' && tf === '5m') { if (!i5.candles.length) throw new Error('No archived bars'); return i5; }
        if (tf === '1d') { // the prior daily bars, plus today's bar so far from the archived 5-minute bars (as the live feed has)
          const c = before(sym === '^VIX' ? vix : daily);
          if (!c) throw new Error('No daily bars');
          const k = done(bd?.[sym === '^VIX' ? '^VIX' : 'SPY']?.['5m'])?.candles;
          if (!k?.length) return c;
          return { ...c, candles: [...c.candles, { time: k[0].time, open: k[0].open, high: Math.max(...k.map((x) => x.high)), low: Math.min(...k.map((x) => x.low)), close: k.at(-1).close, volume: k.reduce((x, y) => x + (y.volume || 0), 0) }] };
        }
        throw new Error(`No archived ${sym} ${tf}`);
      },
      getGamma, getQuant: (sym, date) => quant(sym, date), getFlow: () => flowAsOf(d, at), getPrior: prior,
      missing: ['SPX', 'QQQ', 'ES'].filter((x) => !gam[x]).concat(i5.candles.length ? [] : ['bars']),
    };
  }
  async function decisionsFor(d, daily, vix) {
    let live = {};
    try { live = readJson(path.join(dir, 'decisions', `${d}.json`)) || {}; } catch { /* rebuild below */ }
    const out = { ...live };
    const first = snapFiles(d).find((f) => { const m = +f.slice(4, 6) * 60 + +f.slice(6, 8); return m >= 585 && m <= 660; }); // a morning chain only
    if (HZ.every((h) => out[h]) || !first) return out;
    // rebuild the missing horizons from the morning archive, with every signal source the bot reads
    const a = readArchive(dir, d, first);
    const src = archiveSource(d, first, a, daily, vix);
    const bundle = await trader.gather(src);
    const acct = trader.snapshot().state;
    for (const h of HZ) {
      if (out[h]) continue;
      const pos = [...acct.positions, ...acct.closed].find((p) => p.id === `${d}-${h}`);
      try { const r = trader.rebuildDecision(bundle, h, a.savedAt, pos?.strat ?? null); if (r) { r.missing = src.missing; out[h] = r; } } catch (e) { log(`Could not rebuild the ${d} ${h} decision: ${e.message}`); }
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
  // A measure returns {effect, t, n}: n = trading days; positive effect = the change helps.
  const measures = {
    count: (rows, id) => bySession(rows, (x) => x.r.wconf.includes(id), (x) => x.r.wconflict.includes(id)),
    watch: (rows, id) => flip(bySession(rows, (x) => x.r.conf.includes(id), (x) => x.r.conflict.includes(id))),
    wallOn: (rows) => flip(bySession(rows.filter((x) => x.r.bias === 'bull' || x.r.bias === 'bear'), (x) => !!x.r.wall, () => true)),
    bias: (rows, fam, h, dir) => { const m = bySession(rows.filter((x) => x.r.h === h), (x) => x.r.fam === fam, () => true); return dir > 0 ? m : flip(m); },
    exit: (rows, fam, h, plan, base) => byDay(rows.filter((x) => x.r.fam === fam && x.r.h === h), (xs) => {
      const d = xs.map((x) => { const a = outcome(x.r, plan), b = outcome(x.r, base); return a && b ? a.ror - b.ror : null; }).filter((v) => v != null);
      return d.length ? avg(d) : null;
    }),
    // Confluence band: average return on risk of the trades in [lo, hi] confluences that pass every other conviction rule
    // (gamma veto, more confluences than conflicts, the wall veto if on). sign -1 = the change removes that band.
    conf: (rows, fam, h, lo, hi, sign) => { const m = byDay(rows.filter((x) => x.r.fam === fam && x.r.h === h && inBand(x, lo, hi)), (xs) => avg(xs.map((x) => x.o.ror))); return sign > 0 ? m : flip(m); },
  };
  // Signal combinations (pairs and triples, counted or watch-only) that backed the same trade thesis. For each: per trading
  // day the share of its trades that made money, then a Wilson lower bound across days (the win rate we can be fairly
  // sure of) and the two halves of the history separately (an edge that only shows in one half is likely luck).
  // "Proven" = 12+ days, lower bound >= 55% at z 2.5 (strict, because hundreds of combinations are tested), both halves
  // >= 55% and a positive average return on risk. Report only: combinations do not change trading.
  function combos(rows) {
    const wilson = (p, n, z) => (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);
    const by = new Map();
    for (const x of rows) {
      const sup = [...new Set([...x.r.conf, ...x.r.wconf])].sort();
      const put = (sigs) => {
        const k = `${x.r.bias}:${sigs.join('+')}`;
        let c = by.get(k);
        if (!c) by.set(k, (c = { sigs, bias: x.r.bias, days: new Map(), fams: {}, keys: [] }));
        if (!c.days.has(x.r.date)) c.days.set(x.r.date, []);
        c.days.get(x.r.date).push(x.o);
        (c.fams[x.r.fam] ||= []).push(x.o.ror);
        c.keys.push(x.r.key);
      };
      for (let i = 0; i < sup.length; i++) for (let j = i + 1; j < sup.length; j++) {
        put([sup[i], sup[j]]);
        for (let k = j + 1; k < sup.length; k++) put([sup[i], sup[j], sup[k]]);
      }
    }
    const out = [];
    for (const c of by.values()) {
      const n = c.days.size;
      if (n < 4) continue;
      const dates = [...c.days.keys()].sort(), win = (d) => avg(c.days.get(d).map((o) => (o.ror > 0 ? 1 : 0)));
      const p = avg(dates.map(win)), half = Math.floor(n / 2), h1 = avg(dates.slice(0, half).map(win)), h2 = avg(dates.slice(half).map(win));
      const all = dates.flatMap((d) => c.days.get(d)), ror = avg(dates.map((d) => avg(c.days.get(d).map((o) => o.ror))));
      const fam = Object.entries(c.fams).filter(([, a]) => a.length >= 3).sort((a, b) => avg(b[1]) - avg(a[1]))[0];
      const strength = wilson(p, n, 1.65), strict = wilson(p, n, 2.5);
      out.push({ sigs: c.sigs, bias: c.bias, days: n, trades: all.length, win: +p.toFixed(3), strength: +strength.toFixed(3), strict: +strict.toFixed(3), halves: [+h1.toFixed(2), +h2.toFixed(2)],
        hitTarget: +(all.filter((o) => o.why === 'target').length / all.length).toFixed(3), avgRor: +ror.toFixed(4), bestFam: fam ? { fam: fam[0], avgRor: +avg(fam[1]).toFixed(4), n: fam[1].length } : null,
        proven: n >= LEARN.minN && strict >= 0.55 && Math.min(h1, h2) >= 0.55 && ror > 0, sig: c.keys.sort().join('|'), same: [] });
    }
    out.sort((a, b) => b.strength - a.strength || b.avgRor - a.avgRor || a.sigs.length - b.sigs.length);
    // combinations that backed exactly the same trades are one finding: keep the first, list the others with it
    const seen = new Map();
    for (let i = 0; i < out.length; i++) {
      const k = `${out[i].bias}|${out[i].sig}`, first = seen.get(k);
      if (first) { first.same.push(out[i].sigs); out.splice(i--, 1); } else seen.set(k, out[i]);
    }
    for (const x of out) delete x.sig;
    return { tested: out.length, proven: out.filter((x) => x.proven).slice(0, 20), top: out.filter((x) => x.avgRor > 0).slice(0, 25) };
  }
  const passes = (x) => !x.r.conflict.includes('regime') && x.r.conf.length > x.r.conflict.length && !(S.overrides.wallVeto && x.r.wall);
  const inBand = (x, lo, hi) => passes(x) && x.r.conf.length >= lo && x.r.conf.length <= hi;
  const confOf = (fam, h) => ({ lo: LEARN.conf.def, hi: null, ...(S.overrides.conf[`${fam} ${h}`] || {}) });
  // What each confluence count did, per strategy family and horizon (days to expiration): days, average return on risk,
  // and how often the trade reached its profit target. Then the best contiguous range with enough days behind it.
  function ranges(rows) {
    const out = {};
    for (const fam of Object.keys(Bot.PROFILES)) for (const h of HZ) {
      const xs = rows.filter((x) => x.r.fam === fam && x.r.h === h && passes(x));
      if (!xs.length) continue;
      const by = {};
      for (let k = 1; k <= 9; k++) {
        const band = xs.filter((x) => (k === 9 ? x.r.conf.length >= 9 : x.r.conf.length === k));
        if (!band.length) continue;
        const m = byDay(band, (b) => avg(b.map((x) => x.o.ror)));
        by[k] = { days: m.n, avgRor: +m.effect.toFixed(4), t: +m.t.toFixed(2), hitTarget: +(band.filter((x) => x.o.why === 'target').length / band.length).toFixed(3) };
      }
      let best = null;
      for (let lo = 1; lo <= 9; lo++) for (let hi = lo; hi <= 9; hi++) {
        const m = byDay(xs.filter((x) => x.r.conf.length >= lo && (hi === 9 || x.r.conf.length <= hi)), (b) => avg(b.map((x) => x.o.ror)));
        if (m.n >= LEARN.minN / 2 && (!best || m.effect > best.avgRor)) best = { lo, hi: hi === 9 ? null : hi, days: m.n, avgRor: +m.effect.toFixed(4), t: +m.t.toFixed(2) };
      }
      out[`${fam} ${h}`] = { by, best, current: confOf(fam, h) };
    }
    return out;
  }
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
      // confluence range: one step on the minimum, or a ceiling
      const cc = confOf(fam, h), [LO, HI] = LEARN.conf.lo, name = `${Bot.PROFILES[fam].label.toLowerCase()} (${h})`;
      const range = (x) => `${x.lo}${x.hi ? `–${x.hi}` : '+'}`;
      const step = (next, band, sign, why) => {
        const prev = { ...(ov.conf[`${fam} ${h}`] || {}) };
        out.push({ knob: `conf:${fam}:${h}`, key: `conf:${fam}:${h}:${range(next)}`, kind: 'conf', args: [fam, h, band[0], band[1], sign, prev], desc: `${name} confluences ${range(cc)} → ${range(next)} (${why})`, ...measures.conf(rows, fam, h, band[0], band[1], sign),
          apply: () => { if (next.lo === LEARN.conf.def && !next.hi) delete ov.conf[`${fam} ${h}`]; else ov.conf[`${fam} ${h}`] = { lo: next.lo, hi: next.hi }; },
          undo: () => { if (Object.keys(prev).length) ov.conf[`${fam} ${h}`] = prev; else delete ov.conf[`${fam} ${h}`]; } });
      };
      if (cc.lo > LO) step({ ...cc, lo: cc.lo - 1 }, [cc.lo - 1, cc.lo - 1], 1, `trades with ${cc.lo - 1} confluences paid`);
      if (cc.lo < HI && (!cc.hi || cc.lo < cc.hi)) step({ ...cc, lo: cc.lo + 1 }, [cc.lo, cc.lo], -1, `trades with ${cc.lo} lost`);
      if (!cc.hi) { for (let k = cc.lo + 1; k <= 9; k++) step({ ...cc, hi: k - 1 }, [k, 99], -1, `trades with ${k}+ lost`); }
      else {
        step({ ...cc, hi: cc.hi + 1 > 8 ? null : cc.hi + 1 }, [cc.hi + 1, cc.hi + 1 > 8 ? 99 : cc.hi + 1], 1, `trades with ${cc.hi + 1}${cc.hi + 1 > 8 ? '+' : ''} paid`);
        if (cc.hi > cc.lo) step({ ...cc, hi: cc.hi - 1 }, [cc.hi, cc.hi], -1, `trades with ${cc.hi} lost`);
      }
    }
    return out;
  }
  const remeasure = (c, rows) => {
    if (c.kind === 'conf') { const [fam, h, lo, hi, sign] = c.args; return measures.conf(rows, fam, h, lo, hi, sign); }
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
    const J = { date: today, at: Date.now(), resolved: newly.length, totalResolved: all.length, gaps: gaps(newly), gates: gateReport(all), ranges: ranges(all), combos: combos(all), lessons: [], proposals: [], applied: [], reverted: [], kept: [], recognized: [] };
    for (const c of J.combos.proven) J.lessons.push(`Proven combination (${c.bias}): ${c.sigs.map((x) => S.names[x] || x).join(' + ')}, ${Math.round(c.win * 100)}% of trades made money over ${c.days} days (at least ${Math.round(c.strict * 100)}% with high confidence), ${pct(c.avgRor)} on risk.`);
    // feed the bot's memory with what the trades it did not take would have done (taken trades already learned live)
    for (const r of newly) { if (r.taken || fed.has(r.key)) continue; const o = outcome(r); if (o) Bot.learnFrom(r.ctxKey, r.id, o.pl, r.riskLot, r.rebuilt ? 0.5 : 1); }

    // probation of earlier changes
    for (const c of S.changes.filter((x) => x.status === 'probation')) {
      const m = remeasure(c, all.filter((x) => x.r.date > c.date)); // only samples from after the change
      if (m.n < LEARN.probation) continue;
      const i = S.ideas[c.key];
      if (m.effect < 0 && (m.t <= -1 || m.n >= 3 * LEARN.probation)) {
        rollback(c);
        c.status = 'reverted'; c.judged = today; c.post = { effect: m.effect, t: m.t, n: m.n };
        if (i) { i.status = 'reverted'; i.reverts++; }
        J.reverted.push(`${c.desc}: over ${m.n} trading days since, it changed return on risk by ${pct(m.effect)} (t ${m.t.toFixed(1)}), so it was undone.`);
      } else if (m.effect >= 0) {
        c.status = 'kept'; c.judged = today; c.post = { effect: m.effect, t: m.t, n: m.n };
        if (i) { i.status = 'kept'; i.kept = true; }
        J.kept.push(`${c.desc}: held up over ${m.n} new trading days (${pct(m.effect)} on risk).`);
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
      if (p.t >= 1.5) { idea(p.key, p.desc, today, p, strong ? 'proposed' : 'watching'); J.proposals.push(`${p.desc}: ${pct(p.effect)} on risk, t ${p.t.toFixed(1)}, ${p.n} days${b.note ? ` — ${b.note}` : ''}${strong ? '' : ' (not enough yet)'}.`); }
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
      J.applied.push(`${p.desc} (${pct(p.effect)} on risk, t ${p.t.toFixed(1)}, over ${p.n} trading days).`);
    }
    apply();

    // plain-language lessons
    const gr = J.gates;
    const taken = gr.taken, blocked = Object.entries(gr).filter(([k]) => k !== 'taken' && gr[k].n >= 10);
    for (const [k, v] of blocked) if (taken?.n >= 10 && v.avgRor > taken.avgRor + 0.05) J.lessons.push(`Trades kept out by ${GATE[k] ?? k} averaged ${pct(v.avgRor)} on risk vs ${pct(taken.avgRor)} for the trades taken (${v.n} vs ${taken.n}): that gate may be filtering out better trades.`);
    const nSess = new Set(all.map((x) => x.r.date)).size;
    if (!J.applied.length && !J.reverted.length) J.lessons.push(nSess < LEARN.minN ? `Still collecting: ${nSess} trading days resolved so far; a change needs ${LEARN.minN}+ days of evidence.` : 'No change cleared the evidence bar today.');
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
    else if (c.kind === 'conf') { const [fam, h, , , , prev] = c.args; if (prev && Object.keys(prev).length) ov.conf[`${fam} ${h}`] = prev; else delete ov.conf[`${fam} ${h}`]; }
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
    return { msg, cfg: { ...LEARN, frozen: [...LEARN.frozen] }, names: S.names, overrides: S.overrides, changes: S.changes.slice(-40).reverse(), ideas: Object.values(S.ideas).sort((a, b) => (b.history.at(-1)?.date || '').localeCompare(a.history.at(-1)?.date || '')).slice(0, 60), journal, outcomes: { total: Object.keys(O).length, resolved } };
  }

  // Every signal the bot would have read on day d at the morning chain (for checking a rebuild): [{h, signals}]
  async function signalsOn(d, daily, vix) {
    const first = snapFiles(d).find((f) => { const m = +f.slice(4, 6) * 60 + +f.slice(6, 8); return m >= 585 && m <= 660; });
    if (!first) return null;
    const a = readArchive(dir, d, first), src = archiveSource(d, first, a, daily, vix), bundle = await trader.gather(src);
    return withClock(a.savedAt, () => { const c = trader.assemble(bundle); return HZ.map((h) => ({ h, signals: trader.rankAll(c, h)?.signals.map((x) => ({ id: x.id, name: x.name, watch: !!x.watch, na: x.na && !x.watch, vote: x.watch ? x.raw : x.dir, vol: x.vol, detail: x.detail })) })); });
  }

  setInterval(() => { if (Date.now() - lastTry > 10 * 60e3) run(); }, 60e3);
  setTimeout(() => run(), 30e3);
  return { run, status, signalsOn };
}
