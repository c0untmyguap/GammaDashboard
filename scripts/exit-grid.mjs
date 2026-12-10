// Backtest grid for the per-strategy holding plans (PROFILES in public/js/bot.js).
// Replays the last 21 sessions (proxy gamma, model prices; see backtest.js) under every target / stop / time-exit
// combination and reports, per strategy family and horizon, the best plans by average return on risk.
// Read-only. Needs the local server running for candles:  node scripts/exit-grid.mjs [port]
import { runBacktest, summarize } from '../public/js/backtest.js';
import { PROFILES, EXIT, profileKey } from '../public/js/bot.js';

const port = process.argv[2] || 5173;
const get = async (s, tf) => (await fetch(`http://127.0.0.1:${port}/api/candles?symbol=${encodeURIComponent(s)}&tf=${tf}`)).json();
const [bars, daily, vix] = await Promise.all([get('SPY', '15m60'), get('SPY', '1d'), get('^VIX', '1d')]);
const base = { bars, daily, vix, symbol: 'SPY', skew: { a: 0.12, b: 0.04 }, scale: { daily: 1.2, weekly: 1.0, monthly: 0.95 }, mgmt: 'managed', minConf: 6, requireConv: true, gammaVeto: true };

const CREDIT = new Set(['creditVert', 'condor', 'bwb']);
const TP = [0.2, 0.3, 0.5, 0.75, 1];
const SL = { credit: [1, 1.5, 2, null], debit: [0.4, 0.6, 0.8, null] }; // paired by index
const TE = [null, 0.5, 0.75, 0.9];
const saved = JSON.parse(JSON.stringify(PROFILES));

const HZ = ['daily', 'weekly', 'monthly'];
const pick = (trades, k, h) => trades.filter((t) => profileKey(t.strat) === k && t.horizon === h);
const rows = {}; // "family horizon" -> [{plan, s}]
const t0 = Date.now();
let runs = 0;
for (const tp of TP) for (let si = 0; si < SL.credit.length; si++) for (const te of TE) {
  for (const [k, p] of Object.entries(PROFILES)) Object.assign(p, { tp, sl: CREDIT.has(k) ? SL.credit[si] : SL.debit[si], timeExit: te, by: null });
  const r = await runBacktest(base);
  runs++;
  for (const k of Object.keys(PROFILES)) for (const h of HZ) {
    const plan = { tp, sl: CREDIT.has(k) ? SL.credit[si] : SL.debit[si], timeExit: te };
    (rows[`${k} ${h}`] ||= []).push({ plan, s: summarize(pick(r.trades, k, h)) });
  }
  if (runs === 1) console.error(`one run took ${((Date.now() - t0) / 1000).toFixed(1)}s; ${TP.length * SL.credit.length * TE.length} runs`);
}
for (const [k, p] of Object.entries(saved)) Object.assign(PROFILES[k], p);

// the plans in use now, and the old flat targets, for comparison
const current = await runBacktest(base);
EXIT.profiles = false;
const legacy = await runBacktest(base);
EXIT.profiles = true;

const f = (s) => (s.n ? `n${s.n} win ${(s.winRate * 100).toFixed(0)}% avgRoR ${(s.avgRor * 100).toFixed(1)}% net ${s.net.toFixed(0)} dd ${s.maxDD.toFixed(0)}` : 'n0');
for (const [key, list] of Object.entries(rows)) {
  const [k, h] = key.split(' ');
  list.sort((a, b) => b.s.avgRor - a.s.avgRor);
  console.log(`
== ${PROFILES[k].label} · ${h} ==
  current  ${f(summarize(pick(current.trades, k, h)))}
  old flat ${f(summarize(pick(legacy.trades, k, h)))}`);
  for (const x of list.slice(0, +(process.argv[3] || 3))) console.log(`  tp ${x.plan.tp} sl ${x.plan.sl} time ${x.plan.timeExit}  ${f(x.s)}`);
}
console.log(`
window ${legacy.window.from}..${legacy.window.to} (${legacy.window.sessions} sessions); all entries, proxy gamma and model prices`);
