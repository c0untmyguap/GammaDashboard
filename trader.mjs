// Server-side paper trader: runs the bot on a $10,000 fake account during market hours.
//
// Each trading session (ET):
//   09:35+   train the bot on each horizon's live setup (once per session)
//   10:00+   open the top conviction pick per horizon (intraday until 13:30 and only on real-time data,
//            weekly/monthly until 15:00)
//   all day  mark open positions at chain mids, every 2 min on real-time data (5 min if delayed); close on target / stop
//   16:05+   settle positions expiring today at the closing price
// On early-close days (13:00) every afternoon time moves 3 hours earlier.
// State is saved to data/paper-account.json; the bot's learned memory to data/paper-brain.json.
import fs from 'node:fs';
import path from 'node:path';
import { buildMarket, nearestStrike } from './public/js/data.js';
import { expiryMs, yearsTo, closeMin, withClock } from './public/js/math.js';
import { readJson, writeJson } from './safefile.mjs';
import { computeLevels, groupExps } from './public/js/levels.js';
import { intradayProfile, realizedVol, rsi, vixStats, ivProfile } from './public/js/indicators.js';
import { buildSignals, scoreTemplate, qualifies, entryPlan, wallVeto, watchVotes } from './public/js/confluence.js';
import * as Bot from './public/js/bot.js';
import { describeLegs } from './public/js/strategies.js';

export const CFG = {
  symbol: 'SPY',
  startCapital: 10000,
  startDate: '2026-11-13',
  riskPerTrade: 0.05, // max loss per trade as a share of equity
  budgetSlack: 0.05, // a single lot may exceed the per-trade budget by up to 5% (never the open-risk cap), so a top pick isn't lost by a few dollars
  maxOpenRisk: 0.35, // total max loss of open positions as a share of equity
  maxLots: 10,
  maxOpen: { daily: 1, weekly: 3, monthly: 2 },
  entryFrom: 10 * 60, // minutes after midnight ET
  entryUntil: { daily: 13 * 60 + 30, weekly: 15 * 60, monthly: 15 * 60 },
  rules: { minConf: 6, maxConflicts: 99, gammaVeto: true, wallVeto: false }, // wallVeto: only the learner turns it on, on evidence
  familyBias: {}, // rank nudges per "family horizon", set by the learner (learner.mjs)
  confBy: {}, // confluence range { lo, hi } per "family horizon", set by the learner; default rules.minConf and no ceiling
  flyPref: 0.3,
  exit: { profiles: true }, // per-strategy holding plans: Bot.PROFILES (target, stop, time exit per family and horizon)
  minReward: 0.2, // skip trades whose profit target is under 20% of their max loss (backtest: those averaged ~0% return on risk)
  train: { episodes: 2000, rvPos: 0.8, rvNeg: 1.25, pin: 0.6, reliability: 0.7 },
  slipPerLeg: 0.02, // $ per share worse than mid on every leg, each side
  feePerContract: 0.65, // per contract per side
  checkEveryMs: 5 * 60e3,
  minTargetLot: 5, // skip trades whose profit target is under $5 per lot: not worth the fills
  intradayNeedsRealtime: true, // no 0DTE entries on delayed quotes
};
const HZ = ['daily', 'weekly', 'monthly'];
const HL = { daily: 'Intraday', weekly: 'Weekly', monthly: 'Monthly' };

let ctx = null; // { getChain, getCandles, dir }
let state = null;
let busy = false;
let lastRun = 0;

// ---------- persistence ----------
const file = (n) => path.join(ctx.dir, n);
function load() {
  fs.mkdirSync(ctx.dir, { recursive: true });
  // Only a file that was never there starts a new account; an unreadable one throws, and the server tries again in a minute.
  state = readJson(file('paper-account.json'), { backup: true });
  if (!state) {
    state = { created: Date.now(), startCapital: CFG.startCapital, realized: 0, positions: [], closed: [], equity: [], log: [], sessions: {}, trainedOn: {} };
    log(`Paper account opened with $${CFG.startCapital.toLocaleString()}. Trading starts ${CFG.startDate} at 10:00 ET.`);
  }
  try { Object.assign(Bot.brain.post, readJson(file('paper-brain.json'), { backup: true }) || {}); } catch (e) { console.error(`[paper] ${e.message} The bot starts with an empty memory.`); }
}
function save() {
  writeJson(file('paper-account.json'), state, { backup: true });
  writeJson(file('paper-brain.json'), Bot.brain.post, { backup: true });
}
function log(msg) {
  state.log.unshift({ t: Date.now(), msg });
  state.log.length = Math.min(state.log.length, 400);
  console.log(`[paper] ${msg}`);
}

// ---------- time ----------
const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute, dow: p.weekday };
}

// ---------- pricing ----------
function legMid(mkt, l) {
  if (l.type === 'S') return mkt.spot;
  const x = mkt.byExp.get(l.exp);
  const o = x && (l.type === 'C' ? x.calls : x.puts).get(l.k);
  if (o && o.mid > 0) return o.mid;
  return l.type === 'C' ? Math.max(mkt.spot - l.k, 0) : Math.max(l.k - mkt.spot, 0); // expired / missing: intrinsic
}
// A live leg that the feed left out has no price: its intrinsic value would look like a huge loss or gain.
const book = (mkt, l) => { const x = mkt.byExp.get(l.exp); return x && (l.type === 'C' ? x.calls : x.puts).get(l.k); };
const priced = (mkt, legs) => legs.every((l) => l.type === 'S' || expiryMs(l.exp) <= Date.now() || book(mkt, l));
const offered = (mkt, legs) => legs.every((l) => l.type === 'S' || book(mkt, l)?.ask > 0);
const sgn = (l) => (l.action === 'buy' ? 1 : -1);
const mult = (l) => (l.type === 'S' ? 1 : 100);
const contractsPerLot = (legs) => legs.reduce((a, l) => a + (l.type === 'S' ? 0 : l.qty), 0);
const slipPerLot = (legs) => legs.reduce((a, l) => a + (l.type === 'S' ? 0 : CFG.slipPerLeg * 100 * l.qty), 0);
// value of one lot at mids (+ = you own value, - = you owe)
const valueLot = (mkt, legs) => legs.reduce((a, l) => a + sgn(l) * l.qty * mult(l) * legMid(mkt, l), 0);

function equityNow() {
  const unreal = state.positions.reduce((a, p) => a + (p.unrealized || 0), 0);
  return state.startCapital + state.realized + unreal;
}
const openRisk = () => state.positions.reduce((a, p) => a + p.riskLot * p.lots, 0);

// ---------- market context ----------
// gather() fetches (async); assemble() is pure and follows the math.js clock, so the learner can rebuild a past
// decision from archived chains with withClock(). `src` defaults to the live data feeds.
export async function gather(src = ctx) {
  const soft = (p) => (p ? p.catch(() => null) : null);
  const raw = await src.getChain(CFG.symbol);
  const [i5, d1, vx] = await Promise.all([soft(src.getCandles(CFG.symbol, '5m')), soft(src.getCandles(CFG.symbol, '1d')), soft(src.getCandles('^VIX', '1d'))]);
  const ip0 = i5 ? intradayProfile(i5.candles, i5.gmtoffset) : null;
  const quant = ip0 && src.getQuant ? await soft(src.getQuant(CFG.symbol, ip0.sessionDate)) : null;
  // index gamma: SPX (big-money hedging), /ES = SPX + basis, QQQ (tech)
  const [spx, es, qqq] = await Promise.all(['SPX', 'ES', 'QQQ'].map((s) => (src.getGamma ? soft(src.getGamma(s)) : null)));
  const day = ip0?.sessionDate || String(raw.quote?.last_trade_time || '').slice(0, 10) || null;
  const prior = day && src.getPrior ? await soft(Promise.resolve().then(() => src.getPrior(CFG.symbol, day))) : null; // archived prior sessions (prior.mjs)
  return { raw, i5, d1, vx, quant, spx, es, qqq, prior, flow: src.getFlow?.() ?? null };
}
export function assemble(b) {
  const { raw, i5, d1, vx, quant, spx, es, qqq } = b;
  const mkt = buildMarket(raw);
  if (!(mkt.spot > 0) || !mkt.exps.length) throw new Error(`The ${CFG.symbol} chain came back empty`);
  const results = {};
  for (const g of HZ) { const ex = groupExps(mkt, g, []); const r = ex.length ? computeLevels(mkt, ex) : null; results[g] = r?.total ? r : null; } // no open interest = unknown, not "positive gamma"
  { const ex = groupExps(mkt, 'next', []); const r = ex.length ? computeLevels(mkt, ex) : null; results.next = r?.total ? r : null; } // Quant Levels set (watch-only signal)
  const ip = i5 ? intradayProfile(i5.candles, i5.gmtoffset) : null;
  const rv5 = d1 ? realizedVol(d1.candles, 5) : null, rv20 = d1 ? realizedVol(d1.candles, 20) : null;
  const vix = vx ? vixStats(vx.candles, vx.gmtoffset) : null;
  const rsiD = d1 ? rsi(d1.candles.map((c) => c.close)) : null;
  const idx = { spx, es, qqq, map: spx && CFG.symbol === 'SPY' ? mkt.spot / spx.spot : null };
  const env = (h) => {
    const lv = results[h];
    if (!lv) return null;
    const exp = Bot.horizonExp(mkt, h);
    const iv = ivProfile(mkt, exp);
    const rv = h === 'daily' ? (ip?.rvIntraday || rv5) : h === 'weekly' ? ((rv5 || 0) + (rv20 || 0)) / 2 || null : rv20;
    const sm = mkt.spot * iv.atm * Math.sqrt(Math.max(yearsTo(exp), 1 / 365));
    return { S: mkt.spot, horizon: h, lv, all: results, ip, iv, rv, rsiD, vix, mem: null, sm, exp, idx, symbol: CFG.symbol, flow: b.flow, quant, mkt, prior: b.prior, bars: i5 };
  };
  return { raw, mkt, results, ip, d1, env, idx };
}
async function context(src) { return assemble(await gather(src)); }

// Every strategy template for one horizon, scored and ranked (conviction first).
export function rankAll(c, h) {
  const e = c.env(h);
  if (!e) return null;
  const signals = buildSignals(e);
  const key = Bot.marketContext(e.lv, h).key;
  const ranked = Bot.buildTemplates(c.mkt, e.lv, e.exp).map((x) => {
    const sc = scoreTemplate(x.t, signals);
    const plan = entryPlan(x.legs, x.t.bias, e);
    const cell = Bot.brain.post[key]?.[x.t.id];
    const learned = cell && cell.w ? cell.a / (cell.a + cell.b) : 0.5;
    const wall = wallVeto(x.t, x.legs, e.lv, sc, c.mkt.spot); // watch-only unless the learner turned rules.wallVeto on
    const fam = Bot.profileKey(x.t.id);
    const range = CFG.confBy[`${fam} ${h}`]; // confluence range learned for this strategy family and horizon
    const conviction = qualifies(sc, range ? { ...CFG.rules, minConf: range.lo } : CFG.rules) && !(range?.hi && sc.conf.length > range.hi) && !(CFG.rules.wallVeto && wall);
    const rank = (conviction ? 10 : 0) + learned * (1 + 0.15 * sc.net) + (plan.edge > 0 ? 0.05 : 0) + (Bot.FLY_FAMILY.has(x.t.id) ? CFG.flyPref : 0) + (CFG.familyBias[`${fam} ${h}`] || 0);
    return { ...x, sc, plan, learned, conviction, rank, key, wall, fam, watch: watchVotes(x.t, signals), exp: e.exp, entry: { regime: e.lv.regime, flip: e.lv.flip, cw: e.lv.levels.CW?.price, pw: e.lv.levels.PW?.price, iv: e.iv.atm, rv: e.rv, sm: e.sm, vix: e.vix?.value } };
  }).sort((a, b) => b.rank - a.rank);
  return { e, key, ranked, signals };
}

// Price one candidate as the trader would fill it: mid + slippage, worst-case risk incl. fees, target after the plan.
function price(c, x, h) {
  const legs = x.legs.map(({ id, ...l }) => l);
  const n = contractsPerLot(legs);
  const riskLot = Math.max(x.risk, 1) + slipPerLot(legs) + n * CFG.feePerContract * 2; // worst case includes the entry slippage
  const costLot = valueLot(c.mkt, legs) + slipPerLot(legs); // + debit paid / - credit received, after slippage
  return { legs, n, riskLot, costLot, targetLot: Bot.targetProfit({ t: x.t, cost: costLot, st: x.st, horizon: h }) };
}

// Entry gates, in order. Returns why each template was not taken (gate), the tradable list (ok) and the pick (fit).
// budget = null skips sizing (the learner's rebuilt decisions have no account to size against).
function screen(c, r, h, budget = null, room = Infinity) {
  const gate = new Map();
  for (const x of r.ranked) if (!x.conviction) gate.set(x.t.id, CFG.rules.wallVeto && x.wall && qualifies(x.sc, CFG.rules) ? 'wall-veto' : 'not-conviction');
  const list = r.ranked.filter((x) => x.conviction);
  const quoted = list.filter((x) => offered(c.mkt, x.legs));
  for (const x of list) if (!quoted.includes(x)) gate.set(x.t.id, 'no-quote');
  const oneLot = (rk) => (budget != null && rk <= Math.min(budget * (1 + CFG.budgetSlack), room) ? 1 : 0);
  const sized = quoted.map((x) => { const p = price(c, x, h); return { choice: x, ...p, lots: budget == null ? 1 : Math.min(CFG.maxLots, Math.floor(budget / p.riskLot) || oneLot(p.riskLot)) }; });
  for (const z of sized) {
    if (z.targetLot < CFG.minTargetLot || (CREDIT_ONLY.has(z.choice.t.id) && z.costLot >= 0)) gate.set(z.choice.t.id, 'no-value');
    else if (z.targetLot < CFG.minReward * z.riskLot) gate.set(z.choice.t.id, 'low-reward');
  }
  const ok = sized.filter((z) => !gate.has(z.choice.t.id));
  const fit = ok.find((z) => z.lots >= 1) || null;
  for (const z of ok) if (z !== fit) gate.set(z.choice.t.id, z.lots < 1 ? 'budget' : 'ranked-lower');
  return { gate, list, quoted, sized, ok, fit };
}

// The full decision for one horizon: every candidate with its price, signals and gate. The learner replays these against
// the archived chains afterwards to see which trade would have been best and what kept the bot from it.
export function decisionOf(c, r, gate, takenId, at, extra = {}) {
  const cands = [];
  for (const x of r.ranked) {
    if (!offered(c.mkt, x.legs)) continue;
    const p = price(c, x, r.e.horizon);
    cands.push({
      id: x.t.id, name: x.t.name, fam: x.fam, bias: x.t.bias, conv: x.conviction, gate: x.t.id === takenId ? 'taken' : gate.get(x.t.id) || 'unknown',
      rank: +x.rank.toFixed(3), learned: +x.learned.toFixed(3), conf: x.sc.conf.map((s) => s.id), conflict: x.sc.conflict.map((s) => s.id),
      wconf: x.watch.conf, wconflict: x.watch.conflict, wall: x.wall, legs: p.legs, n: p.n, costLot: p.costLot, riskLot: p.riskLot, targetLot: p.targetLot,
      rr: p.targetLot / p.riskLot, maxProfitLot: x.st.maxProfit, unlimitedUp: x.st.unlimitedUp, exp: x.exp, expMs: Math.min(...p.legs.filter((l) => l.type !== 'S').map((l) => expiryMs(l.exp))),
    });
  }
  const e = r.e;
  return { date: et(at).date, h: e.horizon, at, ctxKey: r.key, spot: c.mkt.spot, regime: e.lv.regime, flip: e.lv.flip, cw: e.lv.levels.CW?.price ?? null, pw: e.lv.levels.PW?.price ?? null, sm: e.sm, iv: e.iv.atm, rv: e.rv, vix: e.vix?.value ?? null, taken: takenId, names: Object.fromEntries((r.signals || []).map((x) => [x.id, x.name])), cands, ...extra };
}
// Rebuild a past decision from archived data (no account: gates stop at "eligible"); `takenId` = what the paper bot took.
export function rebuildDecision(bundle, h, at, takenId) {
  return withClock(at, () => {
    const c = assemble(bundle);
    const r = rankAll(c, h);
    if (!r) return null;
    const s = screen(c, r, h);
    for (const z of s.ok) s.gate.set(z.choice.t.id, 'eligible');
    return decisionOf(c, r, s.gate, takenId, at, { rebuilt: true });
  });
}
function recordDecision(d) {
  try {
    const f = path.join(ctx.dir, 'decisions', `${d.date}.json`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const all = readJson(f) || {};
    all[d.h] = d;
    writeJson(f, all);
  } catch (e) { console.error(`[paper] Could not save the decision record: ${e.message}`); }
}

// ---------- actions ----------
async function trainSession(c, date) {
  for (const h of HZ) {
    const lv = c.results[h];
    if (!lv) continue;
    await Bot.train(c.mkt, lv, h, CFG.train.episodes, { ...CFG.train, vwap: c.ip?.vwap }, 'managed', () => {});
  }
  if (!HZ.some((h) => c.results[h])) return; // no open interest yet: try again at the next check
  state.trainedOn[date] = true;
  const r = (g) => (g ? (g.regime === 'positive' ? '+γ' : '−γ') : 'n/a');
  log(`Trained ${CFG.train.episodes.toLocaleString()} episodes per horizon on today's gamma setup. Index gamma (weekly): SPX ${r(c.idx.spx?.groups.weekly)} flip ${c.idx.spx?.groups.weekly?.flip?.toFixed(0) ?? '—'}${c.idx.es?.basis != null ? ` (ES basis ${c.idx.es.basis >= 0 ? '+' : ''}${c.idx.es.basis})` : ''}, QQQ ${r(c.idx.qqq?.groups.weekly)}.`);
}

const CREDIT_ONLY = new Set(['ic_walls', 'ic_em', 'ifly_p1', 'bps_pw', 'bcs_cw']); // pointless without a credit
function openTrades(c, date, hm) {
  for (const h of HZ) {
    const key = `${date}|${h}`;
    if (state.sessions[key] || hm > CFG.entryUntil[h] - (960 - closeMin(date))) continue;
    // 0DTE signals on 15-minute-old quotes are mostly noise: intraday entries need real-time (Schwab) data.
    if (h === 'daily' && CFG.intradayNeedsRealtime && c.raw.delayed !== false) {
      state.sessions[key] = 'delayed-data';
      log(`${HL[h]}: no 0DTE entry today — the options data is 15-min delayed (CBOE). Intraday trading turns on automatically with a real-time Schwab connection.`);
      continue;
    }
    const r = rankAll(c, h);
    if (!r) continue;
    const full = state.positions.filter((p) => p.horizon === h).length >= CFG.maxOpen[h];
    const eq = equityNow();
    const room = CFG.maxOpenRisk * eq - openRisk(), budget = Math.min(CFG.riskPerTrade * eq, room);
    const s = screen(c, r, h, budget, room);
    if (s.list.length && !s.quoted.length && !full) continue; // no live quotes at the moment: try again at the next check
    const done = (status, takenId = null) => {
      state.sessions[key] = status;
      if (status === 'max-open') for (const x of r.ranked) if (!s.gate.has(x.t.id) || s.gate.get(x.t.id) === 'ranked-lower' || s.gate.get(x.t.id) === 'budget') s.gate.set(x.t.id, 'max-open');
      recordDecision(decisionOf(c, r, s.gate, takenId, Date.now(), { status }));
    };
    if (full) { done('max-open'); continue; }
    if (!s.list.length) {
      const best = r.ranked[0];
      log(`${HL[h]}: stood aside — best idea ${best?.t.name ?? '—'} had ${best?.sc.conf.length ?? 0} confluences (need ${CFG.rules.minConf}${CFG.rules.gammaVeto ? ', gamma veto on' : ''}${CFG.rules.wallVeto ? ', wall veto on' : ''}).`);
      done('stood-aside');
      continue;
    }
    const top = s.sized[0];
    if (top && s.gate.get(top.choice.t.id) === 'low-reward') log(`${HL[h]}: top pick ${top.choice.t.name} targets $${top.targetLot.toFixed(0)} on $${top.riskLot.toFixed(0)} risk (${(top.targetLot / top.riskLot * 100).toFixed(0)}%, under the ${(CFG.minReward * 100).toFixed(0)}% reward floor); passing on it.`);
    if (!s.ok.length) {
      log(`${HL[h]}: skipped — none of ${s.list.length} conviction trade(s) had a target of $${CFG.minTargetLot}+ per lot and ${(CFG.minReward * 100).toFixed(0)}%+ of its max loss (and a real credit, for credit spreads).`);
      done('no-value');
      continue;
    }
    if (!s.fit) {
      log(`${HL[h]}: skipped — none of ${s.ok.length} conviction trade(s) fit the $${budget.toFixed(0)} risk budget (smallest needs $${Math.min(...s.ok.map((z) => z.riskLot)).toFixed(0)} per lot).`);
      done('too-large');
      continue;
    }
    const { choice, legs, n, riskLot, lots, costLot, targetLot } = s.fit;
    if (s.fit !== s.ok[0]) log(`${HL[h]}: top pick ${s.ok[0].choice.t.name} needs $${s.ok[0].riskLot.toFixed(0)} per lot (over the $${budget.toFixed(0)} budget); taking the next conviction trade that fits.`);
    const fees = lots * n * CFG.feePerContract;
    const pos = {
      id: `${date}-${h}`, horizon: h, strat: choice.t.id, name: choice.t.name, bias: choice.t.bias, legs, lots,
      openedAt: Date.now(), openSpot: c.mkt.spot, chainTs: c.raw.timestamp, exp: choice.exp, expMs: Math.min(...legs.filter((l) => l.type !== 'S').map((l) => expiryMs(l.exp))),
      costLot, riskLot, maxProfitLot: choice.st.maxProfit, unlimitedUp: choice.st.unlimitedUp, entryFees: fees, ctxKey: choice.key,
      conf: choice.sc.conf.map((x) => x.name), conflicts: choice.sc.conflict.map((x) => x.name), learned: choice.learned,
      entry: choice.entry, bestPl: -fees, worstPl: -fees, // conditions at entry and the P/L range since, for the daily review
      targetLot, unrealized: -fees,
      ...(choice.wall ? { watch: { wallVeto: choice.wall, alt: s.ok.find((z) => z.lots >= 1 && !z.choice.wall)?.choice.t.name ?? null } } : {}),
    };
    state.positions.push(pos);
    done('traded', choice.t.id);
    log(`${HL[h]}: OPEN ${lots}× ${pos.name} ${describeLegs(legs)} @ ${costLot >= 0 ? 'debit' : 'credit'} $${Math.abs(costLot / 100).toFixed(2)}/sh · max loss $${(riskLot * lots).toFixed(0)} · target +$${(pos.targetLot * lots).toFixed(0)} · ${pos.conf.length} confluences.`);
    if (pos.watch) log(`${HL[h]}: watch-only wall veto would have blocked this trade (${pos.watch.wallVeto}; Location vs walls disagrees)${pos.watch.alt ? `; it would have taken ${pos.watch.alt} instead` : ' and stood aside'}.`);
  }
}

function closePos(p, valueExit, reason, extraFees, settlePx) {
  const exitFees = extraFees ?? p.lots * contractsPerLot(p.legs) * CFG.feePerContract;
  const pl = p.lots * (valueExit - p.costLot) - p.entryFees - exitFees;
  state.realized += pl;
  state.positions = state.positions.filter((x) => x !== p);
  const rec = { ...p, closedAt: Date.now(), valueExit, reason, pl, exitFees, settlePx, ror: pl / (p.riskLot * p.lots) };
  delete rec.unrealized;
  state.closed.unshift(rec);
  // real outcome feeds the bot's memory (per lot, higher weight than simulations)
  Bot.learnFrom(p.ctxKey, p.strat, pl / p.lots, p.riskLot, 2);
  log(`${HL[p.horizon]}: CLOSE ${p.lots}× ${p.name} — ${reason} — ${pl >= 0 ? '+' : '-'}$${Math.abs(pl).toFixed(0)} (${(rec.ror * 100).toFixed(0)}% of risk).`);
}

// canExit = false only updates marks (used after the close, when no exit could be filled)
function manage(c, canExit = true) {
  for (const p of [...state.positions]) {
    if (p.expMs <= Date.now()) continue; // expired: only settle() may close it, at the expiration-day close
    if (!priced(c.mkt, p.legs)) { if (!p.unpriced) log(`${HL[p.horizon]}: no quote for a leg of ${p.name}; keeping its last mark until the quotes return.`); p.unpriced = true; continue; }
    delete p.unpriced;
    const val = valueLot(c.mkt, p.legs);
    const plLot = val - p.costLot;
    const feesLot = contractsPerLot(p.legs) * CFG.feePerContract * 2;
    p.markLot = val;
    p.unrealized = p.lots * plLot - p.entryFees - p.lots * contractsPerLot(p.legs) * CFG.feePerContract;
    p.bestPl = Math.max(p.bestPl ?? p.unrealized, p.unrealized);
    p.worstPl = Math.min(p.worstPl ?? p.unrealized, p.unrealized);
    p.markedAt = Date.now();
    p.markSpot = c.mkt.spot;
    const probe = { t: { id: p.strat }, cost: p.costLot, st: { maxProfit: p.maxProfitLot, unlimitedUp: p.unlimitedUp }, risk: p.riskLot, horizon: p.horizon };
    const why = canExit && Bot.exitHit(probe, plLot, feesLot, (Date.now() - p.openedAt) / (p.expMs - p.openedAt));
    if (why) closePos(p, val - slipPerLot(p.legs), why === 'target' ? 'profit target' : why === 'stop' ? 'stop' : 'time exit');
  }
}

async function settle(c, date) {
  const due = state.positions.filter((p) => p.expMs + 5 * 60e3 <= Date.now()); // 5 minutes for the closing price to print
  if (!due.length) return;
  const closes = new Map((c.d1?.candles || []).map((k) => [new Date((k.time + (c.d1.gmtoffset || 0)) * 1000).toISOString().slice(0, 10), k.close]));
  for (const p of due) {
    const d = new Date(p.expMs).toISOString().slice(0, 10);
    const px = closes.get(d) ?? (d === date ? c.mkt?.spot : null); // official close first; live quotes move after hours
    if (px == null) continue;
    const live = p.legs.filter((l) => l.type === 'S' || expiryMs(l.exp) > Date.now()); // these need a price from the chain
    if (live.length && (!c.mkt || !priced(c.mkt, live))) continue;
    if (p.legs.some((l) => l.type !== 'S' && expiryMs(l.exp) > p.expMs && expiryMs(l.exp) <= Date.now() && !closes.has(l.exp))) continue;
    // expiring legs settle at intrinsic; any later-dated legs (diagonals) are closed at mids
    let val = 0, closingContracts = 0;
    for (const l of p.legs) {
      const at = l.type === 'S' || expiryMs(l.exp) > Date.now() ? null : expiryMs(l.exp) <= p.expMs ? px : closes.get(l.exp); // a later leg that has also expired settles at its own close
      if (at != null) val += sgn(l) * l.qty * 100 * (l.type === 'C' ? Math.max(at - l.k, 0) : Math.max(l.k - at, 0));
      else { val += sgn(l) * l.qty * mult(l) * legMid(c.mkt, l) - (l.type === 'S' ? 0 : CFG.slipPerLeg * 100 * l.qty); closingContracts += l.type === 'S' ? 0 : l.qty; }
    }
    closePos(p, val, `expiration @ ${px.toFixed(2)}`, p.lots * closingContracts * CFG.feePerContract, px);
  }
}

// ---------- loop ----------
export async function tick(force = false) {
  if (busy) return;
  const now = Date.now();
  // real-time data (Schwab) allows tighter management than 15-min delayed quotes
  const every = state.lastCheck?.source === 'schwab' ? 2 * 60e3 : CFG.checkEveryMs;
  if (!force && now - lastRun < every) return;
  const t = et(now);
  if (!force && (t.date < CFG.startDate || ['Sat', 'Sun'].includes(t.dow) || t.hm < 9 * 60 + 35 || t.hm > 17 * 60)) return;
  busy = true;
  lastRun = now;
  try {
    const c = await context().catch(async (e) => {
      // Option chain unavailable: expired positions can still settle from the daily close.
      const n = state.closed.length;
      if (state.positions.some((p) => p.expMs <= now)) await settle({ mkt: null, d1: await ctx.getCandles(CFG.symbol, '1d').catch(() => null) }, t.date);
      if (state.closed.length !== n) state.equity.push({ t: now, equity: equityNow(), realized: state.realized });
      throw e;
    });
    const close = closeMin(t.date), tradingToday = String(c.mkt.quote.last_trade_time || '').startsWith(t.date);
    state.lastCheck = { t: now, spot: c.mkt.spot, chainTs: c.raw.timestamp, tradingToday, source: c.raw.source || 'cboe', delayed: c.raw.delayed !== false };
    await settle(c, t.date); // expired positions first, so they free up risk and never get live-priced
    if (tradingToday || force) {
      if (t.hm < close || force) {
        if (!state.trainedOn[t.date]) await trainSession(c, t.date);
        manage(c);
        if (t.hm >= CFG.entryFrom || force) openTrades(c, t.date, force ? CFG.entryFrom : t.hm);
      }
      if (t.hm >= close + 5) manage(c, false); // final marks at the close
    }
    state.equity.push({ t: now, equity: equityNow(), realized: state.realized });
    if (state.equity.length > 5000) state.equity.splice(0, state.equity.length - 5000);
    save();
  } catch (e) {
    log(`Check failed: ${e.message}`);
    try { save(); } catch (x) { console.error(`[paper] Could not save: ${x.message}`); }
  } finally { busy = false; }
}

export function persist() { save(); } // the learner updates the bot's memory after the close, when no tick saves it

export function snapshot() {
  return { cfg: CFG, state, equity: equityNow(), openRisk: openRisk(), now: Date.now(), et: et() };
}

export function start({ getChain, getCandles, getGamma, getFlow, getQuant, getPrior, dir }) {
  ctx = { getChain, getCandles, getGamma, getFlow, getQuant, getPrior, dir };
  Object.assign(Bot.EXIT, CFG.exit);
  load();
  save();
  setInterval(() => tick(), 60e3);
  tick();
  return { snapshot, tick, context };
}
