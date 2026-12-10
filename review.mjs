// Daily session review: after each close, logs what the market, the signals and the paper account did, and works out why
// each trade won or lost. Saved to DATA_DIR/reviews/YYYY-MM-DD.json. Sessions missed while the server was off are filled
// in later from daily bars, and are marked as missed because nothing was checking the trades that day.
//
// Why a trade won or lost: the legs are re-priced with their entry volatility, which splits the result into
//   price  the move in SPY            time  days passing at the exit price
//   vol    everything else: volatility changes and quotes that differ from the model       costs  slippage and fees
// The split is an estimate. The headline cause follows fixed rules (see causeOf), so the same facts give the same answer.
import fs from 'node:fs';
import path from 'node:path';
import { positionAt } from './public/js/strategies.js';
import { outcomes } from './ranker.mjs';
import { closeMin } from './public/js/math.js';

const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute };
}
const dkey = (t, off) => new Date((t + off) * 1000).toISOString().slice(0, 10);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const usd = (v) => `${v < 0 ? '-' : '+'}$${Math.abs(v).toFixed(0)}`;
const GAMMA_FROM = '2026-12-03'; // first session with 15-minute gamma profiles
export const REVIEW_AT = 16 * 60 + 30; // after the 16:05 settlement check

// Trading sessions between entry and exit with no check during market hours = nobody watching targets and stops.
const sessionsHeld = (days, from, to) => days.filter((d) => d.date >= et(from).date && d.date <= et(to).date);

// trade: a closed paper trade. days: daily bars [{date, open, high, low, close}]. checked: Set of dates with checks.
export function explainTrade(p, days, checked, cfg) {
  const settled = /^expiration @ ([\d.]+)/.exec(p.reason), S0 = p.openSpot, S1 = p.settlePx ?? (settled ? +settled[1] : p.markSpot);
  const t0 = p.openedAt, t1 = settled ? Math.min(p.closedAt, p.expMs) : p.closedAt;
  const opt = p.legs.filter((l) => l.type !== 'S'), slip = opt.reduce((a, l) => a + cfg.slipPerLeg * 100 * l.qty, 0);
  const V = (S, t) => positionAt(p.legs, S, t).value;
  const gross = p.lots * (p.valueExit + (settled ? 0 : slip) - (p.costLot - slip));
  const price = p.lots * (V(S1, t0) - V(S0, t0)), time = p.lots * (V(S1, t1) - V(S1, t0)), parts = { price, time, vol: gross - price - time, costs: p.pl - gross };
  const held = sessionsHeld(days, t0, t1), missed = held.filter((d) => !checked.has(d.date)).map((d) => d.date);
  // Would a check at the close of a missed session have hit the target? Model estimate at entry volatility, after exit costs.
  const fees = opt.reduce((a, l) => a + l.qty, 0) * cfg.feePerContract * 2;
  const closeMs = (date) => t0 + Math.round((Date.parse(date) - Date.parse(et(t0).date)) / 864e5) * 864e5 + (closeMin(date) - et(t0).hm) * 6e4;
  const hit = missed.map((d) => held.find((x) => x.date === d)).find((d) => closeMs(d.date) < p.expMs && V(d.close, closeMs(d.date)) - p.costLot - slip - fees >= p.targetLot);
  const sd = p.entry?.sm ?? S0 * mean(opt.map((l) => l.iv)) * Math.sqrt(Math.max(p.expMs - t0, 36e5) / (365 * 864e5)), move = S1 - S0;
  const rightWay = p.bias === 'bull' ? move > 0 : p.bias === 'bear' ? move < 0 : p.bias === 'range' ? Math.abs(move) <= sd * 0.8 : Math.abs(move) >= sd * 0.8;
  const cause = causeOf({ p, parts, rightWay, missed, hit });
  const notes = [];
  notes.push(`SPY ${S0.toFixed(2)} to ${S1.toFixed(2)} (${move >= 0 ? '+' : ''}${move.toFixed(2)}, ${(Math.abs(move) / sd).toFixed(1)}× the expected move). The ${p.bias} thesis was ${rightWay ? 'right' : 'wrong'}.`);
  if (missed.length) notes.push(`No checks on ${missed.length} of ${held.length} sessions held, so targets and stops could not trigger${hit ? `. The model estimates the profit target was reached at the ${hit.date} close` : ''}.`);
  if (!rightWay && p.conflicts?.length) notes.push(`Signals that argued against it: ${p.conflicts.join(', ')}.`);
  if (p.pl < 0 && p.bestPl > 0) notes.push(`It was up ${usd(p.bestPl)} at its best.`);
  return { id: p.id, name: p.name, horizon: p.horizon, bias: p.bias, reason: p.reason, pl: p.pl, parts, rightWay, cause, notes, conf: p.conf, conflicts: p.conflicts, missed };
}

export function causeOf({ p, parts, rightWay, missed, hit }) {
  if (p.pl >= 0) return { price: 'Won on price', time: 'Won on time decay', vol: 'Won on volatility / quotes', costs: 'Won on price' }[Object.entries(parts).sort((a, b) => b[1] - a[1])[0][0]];
  if (p.pl - parts.costs > 0) return 'Costs ate the profit';
  if (hit) return 'Server off: missed the profit target';
  if (!rightWay) return p.bias === 'range' ? 'Moved too much' : p.bias === 'move' ? 'Did not move enough' : 'Wrong direction';
  const worst = ['price', 'time', 'vol'].sort((a, b) => parts[a] - parts[b])[0];
  return worst === 'time' ? 'Right idea, time decay too costly' : worst === 'vol' ? 'Right idea, volatility / quotes hurt' : missed.length ? 'Right idea, wrong strikes or exit (server was off)' : 'Right idea, wrong strikes or exit';
}

// What kind of day it was, against the prior VIX close. bar/prev: daily bars.
export function dayRead(bar, prev, vixPrev, vixNow) {
  const sd = prev.close * (vixPrev / 100) / Math.sqrt(252), range = bar.high - bar.low, body = Math.abs(bar.close - bar.open);
  const type = range < 0.8 * sd ? 'Quiet' : body / range >= 0.6 ? `Trend ${bar.close >= bar.open ? 'up' : 'down'}` : 'Two-way';
  return { open: bar.open, high: bar.high, low: bar.low, close: bar.close, prevClose: prev.close, move: bar.close - prev.close, sigma: (bar.close - prev.close) / sd, gapSigma: (bar.open - prev.close) / sd, rangeSigma: range / sd, type, vixPrev, vix: vixNow ?? null };
}

// Each signal's directional, range and big-move calls on the intraday horizon, scored on the move from each snapshot to the close.
export function signalCard(rows, names, daily) {
  const obs = outcomes(rows, 'close', daily), by = new Map();
  for (const o of obs) for (const [id, v] of Object.entries(o.sig)) for (const th of Object.keys(v)) {
    const k = `${id}|${th}`, ok = th === 'bull' ? o.z > 0 : th === 'bear' ? o.z < 0 : th === 'range' ? Math.abs(o.z) < 0.8 : Math.abs(o.z) > 0.8;
    if (!by.has(k)) by.set(k, { id, name: names[id] || id, thesis: th, n: 0, right: 0, pts: 0 });
    const x = by.get(k);
    x.n++; x.right += ok ? 1 : 0; x.pts += th === 'bear' ? -o.z * o.sdPts : th === 'bull' ? o.z * o.sdPts : Math.abs(o.z) * o.sdPts;
  }
  return [...by.values()].map((x) => ({ ...x, pts: x.pts / x.n })).sort((a, b) => b.right / b.n - a.right / a.n || b.n - a.n);
}

// Watch-only wall veto (confluence.js wallVeto): flagged at entry from now on; older trades are re-checked from the
// conflicts, legs and walls saved at entry, so the tally starts with the full history.
export function wallFlag(p) {
  if (p.watch) return p.watch.wallVeto || null;
  if (!p.entry || !p.conflicts?.includes('Location vs walls')) return null;
  const shorts = p.legs.filter((l) => l.action === 'sell' && l.type !== 'S').map((l) => l.k);
  if (!shorts.length) return null;
  const { cw, pw } = p.entry, S = p.openSpot;
  if (p.bias === 'bull' && cw && S < cw && Math.max(...shorts) > cw) return `needs a break above the ${cw} call wall`;
  if (p.bias === 'bear' && pw && S > pw && Math.min(...shorts) < pw) return `needs a break below the ${pw} put wall`;
  return null;
}

export function buildReview(date, { state, cfg, days, i, daily, vix, log, flowCount, gammaCount, late }) {
  const checks = state.equity.filter((e) => { const x = et(e.t); return x.date === date && x.hm >= 570 && x.hm < 960; });
  const checked = new Set(state.equity.filter((e) => { const x = et(e.t); return x.hm >= 570 && x.hm < 960; }).map((e) => et(e.t).date));
  const onDay = state.equity.filter((e) => et(e.t).date === date), before = state.equity.filter((e) => et(e.t).date < date).at(-1);
  const start = before?.equity ?? state.startCapital, end = onDay.at(-1)?.equity ?? start;
  const trades = state.closed.filter((p) => et(p.closedAt).date === date).map((p) => explainTrade(p, days, checked, cfg));
  const opened = [...state.positions, ...state.closed].filter((p) => et(p.openedAt).date === date).map((p) => ({ id: p.id, name: p.name, horizon: p.horizon, conf: p.conf.length, conflicts: p.conflicts.length }));
  const rows = log.rows.filter((r) => r.date === date), v = new Map(vix.candles.map((c) => [dkey(c.time, vix.gmtoffset || 0), c.close]));
  const market = dayRead(days[i], days[i - 1], v.get(days[i - 1].date) ?? 18, v.get(date));
  const activity = state.log.filter((l) => et(l.t).date === date).map((l) => l.msg).reverse();
  const close = closeMin(date), slots = (close - 600) / 30, gammaSlots = (close - 585) / 15 + 1; // 12 and 26, fewer on early-close days
  const data = { checks: checks.length, signalSlots: rows.length, slots, gammaSlots, flow: flowCount(date), gamma: gammaCount(date), failed: activity.filter((m) => m.startsWith('Check failed')).length };
  const r = { date, madeAt: Date.now(), late, market, account: { start, end, pl: end - start }, opened, trades, notTraded: activity.filter((m) => /stood aside|skipped|no 0DTE entry/.test(m)), signals: rows.length ? signalCard(rows, log.names, daily) : [], data };
  r.wrong = []; r.right = [];
  if (!data.checks) r.wrong.push(`No checks during market hours: the server was off${state.positions.some((p) => et(p.openedAt).date < date) || state.closed.some((p) => et(p.openedAt).date < date && et(Math.min(p.closedAt, p.expMs)).date >= date) ? ' while a trade was open' : ''}.`);
  else if (data.signalSlots < slots && log.rows[0]?.date <= date) r.wrong.push(`Only ${data.signalSlots} of ${slots} signal snapshots were logged.`);
  if (date >= GAMMA_FROM && data.gamma < gammaSlots) r.wrong.push(`Only ${data.gamma} of ${gammaSlots} SPX gamma profiles were archived.`);
  if (data.failed) r.wrong.push(`${data.failed} check${data.failed > 1 ? 's' : ''} failed (market data errors).`);
  if (r.notTraded.some((m) => /15-min delayed/.test(m))) r.wrong.push('Intraday trading was paused: option data was delayed.');
  if (r.notTraded.some((m) => /risk budget/.test(m) && /skipped/.test(m))) r.wrong.push('A conviction trade was skipped because it was too big for the risk budget.');
  for (const t of trades) (t.pl >= 0 ? r.right : r.wrong).push(`${t.name}: ${usd(t.pl)}. ${t.cause}.`);
  const flagged = state.closed.filter((p) => et(p.closedAt).date <= date && wallFlag(p));
  r.watch = flagged.length ? [`Wall veto (watch-only) has flagged ${flagged.length} closed trade${flagged.length > 1 ? 's' : ''}: ${flagged.filter((p) => p.pl < 0).length} lost, net ${usd(flagged.reduce((a, p) => a + p.pl, 0))}. Blocking them would ${flagged.reduce((a, p) => a + p.pl, 0) < 0 ? 'have helped' : 'have cost money'} so far.`,
    ...state.closed.filter((p) => et(p.closedAt).date === date && wallFlag(p)).map((p) => `Today it flagged ${p.name} (${wallFlag(p)}): ${usd(p.pl)}.`)] : [];
  for (const x of r.signals.filter((y) => y.n >= 4)) {
    if (x.right / x.n >= 0.8) r.right.push(`${x.name} (${x.thesis}) was right on ${x.right} of ${x.n} snapshots.`);
    if (x.right / x.n <= 0.2) r.wrong.push(`${x.name} (${x.thesis}) was right on only ${x.right} of ${x.n} snapshots.`);
  }
  return r;
}

// Patterns across every review: causes, and how often each signal sided with winners and losers.
export function patterns(reviews) {
  const trades = reviews.flatMap((r) => r.trades), causes = {}, sig = {};
  for (const t of trades) {
    const c = (causes[t.cause] ||= { cause: t.cause, n: 0, pl: 0 });
    c.n++; c.pl += t.pl;
    for (const [list, forIt] of [[t.conf, 1], [t.conflicts, 0]]) for (const name of list || []) {
      const s = (sig[name] ||= { name, n: 0, good: 0 });
      s.n++; s.good += (t.pl >= 0) === Boolean(forIt) ? 1 : 0; // backed a winner, or warned against a loser
    }
  }
  const off = reviews.filter((r) => !r.data.checks).length;
  return { sessions: reviews.length, offSessions: off, trades: trades.length, causes: Object.values(causes).sort((a, b) => b.n - a.n || a.pl - b.pl), signals: Object.values(sig).sort((a, b) => b.n - a.n || b.good / b.n - a.good / a.n) };
}

export function startReview({ dir, getCandles, getAccount, getLog }) {
  const root = path.join(dir, 'reviews'), all = new Map();
  try { for (const f of fs.readdirSync(root).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x))) { try { all.set(f.slice(0, 10), JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'))); } catch { /* rebuilt below */ } } } catch { /* none yet */ }
  const flowCount = (d) => { try { return fs.readFileSync(path.join(dir, 'flow', `${d}.jsonl`), 'utf8').split('\n').filter((l) => l.trim()).length; } catch { return 0; } };
  const gammaCount = (d) => { try { return fs.readdirSync(path.join(dir, 'archive', d)).filter((f) => /^SPX-gamma-\d{4}\.json\.gz$/.test(f)).length; } catch { return 0; } };
  let busy = false, lastTry = 0, msg = 'The first review runs after the next close.';

  async function tick() {
    if (busy || Date.now() - lastTry < 10 * 60e3) return;
    const now = et();
    busy = true; lastTry = Date.now();
    try {
      const { state, cfg } = getAccount(), [daily, vix] = await Promise.all([getCandles('SPY', '1d'), getCandles('^VIX', '1d')]);
      const days = daily.candles.map((c) => ({ date: dkey(c.time, daily.gmtoffset || 0), open: c.open, high: c.high, low: c.low, close: c.close }));
      for (let i = 1; i < days.length; i++) {
        const { date } = days[i];
        if (date < cfg.startDate || date > now.date || (date === now.date && now.hm < REVIEW_AT)) continue;
        const closedThen = state.closed.filter((p) => et(p.closedAt).date === date).length, old = all.get(date);
        if (old && old.trades.length === closedThen) continue; // rebuilt only if a trade was settled after the review was made
        const r = buildReview(date, { state, cfg, days, i, daily, vix, log: getLog(), flowCount, gammaCount, late: date !== now.date });
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, `${date}.json`), JSON.stringify(r));
        all.set(date, r);
      }
      msg = 'Reviews run at 16:30 ET each trading day.';
    } catch (e) { msg = `Last review failed: ${e.message}`; console.error(`[review] ${msg}`); } finally { busy = false; }
  }
  const status = () => { const list = [...all.values()].sort((a, b) => (a.date < b.date ? 1 : -1)); return { msg, reviews: list.slice(0, 90), patterns: patterns(list) }; };
  setInterval(tick, 60e3);
  tick();
  return { status, tick };
}
