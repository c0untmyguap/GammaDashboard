// Watch-only signals added Dec 2026 for the learner to test (all listed in confluence.js WATCH). They read the option
// chain (env.mkt), the prior sessions' archived chains (env.prior, from prior.mjs on the server), 5-minute bars
// (env.bars) and the market calendar. Where the data is missing (e.g. in the browser, which has no archive) they are n/a.
import { bs, yearsTo, clock } from './math.js';
import { eventsOn } from './events.js';

const sig = (id, name, horizons) => ({ id, name, horizons, dir: {}, vol: {}, detail: '', na: false });
const side = (d, v) => (d > 0 ? { bull: v, bear: -v } : { bear: v, bull: -v });
const pct = (v, d = 0) => `${(v * 100).toFixed(d)}%`;
const $p = (v) => (+v).toFixed(2);
const PRIOR_GROUP = { daily: 'next', weekly: 'weekly', monthly: 'monthly' }; // yesterday's "next" set is today's 0DTE
const ALL = ['daily', 'weekly', 'monthly'], D = ['daily'], DW = ['daily', 'weekly'];
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// Dealer delta in shares for a set of expirations (dealers long calls, short puts: the GEX convention), optionally
// with time moved forward by dt years or IV scaled by volMul.
function dealerDelta(mkt, exps, S, { dt = 0, volMul = 1 } = {}) {
  let d = 0;
  for (const e of exps) {
    const x = mkt.byExp.get(e);
    if (!x) continue;
    const T = Math.max(yearsTo(e) - dt, 0);
    for (const [book, sign] of [[x.calls, 1], [x.puts, -1]]) for (const o of book.values()) {
      if (!(o.oi > 0) || o.k < S * 0.85 || o.k > S * 1.15) continue;
      d += sign * o.oi * 100 * bs(S, o.k, T, o.ivUsed * volMul, o.type).delta;
    }
  }
  return d;
}
// Shares dealers would trade for a 1σ daily move (to size the charm and vanna flows).
function gammaShares(mkt, exps, S, atm) {
  let g = 0;
  for (const e of exps) {
    const x = mkt.byExp.get(e);
    if (!x) continue;
    const T = Math.max(yearsTo(e), 1e-6);
    for (const [book, sign] of [[x.calls, 1], [x.puts, -1]]) for (const o of book.values()) {
      if (!(o.oi > 0) || o.k < S * 0.85 || o.k > S * 1.15) continue;
      g += sign * o.oi * 100 * bs(S, o.k, T, o.ivUsed, o.type).gamma;
    }
  }
  return Math.abs(g * S * atm * Math.sqrt(1 / 252));
}

export function extraSignals(env) {
  const { S, horizon, lv, all, ip, iv, vix, idx, mkt, prior, quant, sm } = env, out = [];
  const add = (id, name, hs, ready, why, fn) => { const s = sig(id, name, hs); if (ready) { try { fn(s); } catch (e) { s.na = true; s.detail = `Could not compute: ${e.message}`; } } else { s.na = true; s.detail = why; } out.push(s); };
  const pg = prior?.last?.groups?.[PRIOR_GROUP[horizon]];

  // 1. Wall migration since the prior close
  add('wallmig', 'Wall migration since prior close', ALL, pg?.cw != null && pg?.pw != null && lv?.levels.CW && lv?.levels.PW, 'Needs the prior session\'s archived chain.', (s) => {
    const cw = lv.levels.CW.price, pw = lv.levels.PW.price, dc = cw - pg.cw, dp = pw - pg.pw, tol = Math.max(0.1 * sm, 0.5);
    const up = (v) => v > tol, dn = (v) => v < -tol, txt = `Call wall ${$p(pg.cw)} → ${$p(cw)}, put wall ${$p(pg.pw)} → ${$p(pw)}`;
    if (up(dc) && up(dp)) { s.dir = side(1, 0.75); s.detail = `${txt}: both walls moved up with the market.`; }
    else if (dn(dc) && dn(dp)) { s.dir = side(-1, 0.75); s.detail = `${txt}: both walls moved down.`; }
    else if (up(dc) && dn(dp)) { s.dir = { move: 0.5 }; s.detail = `${txt}: walls spreading apart, a wider range.`; }
    else if (dn(dc) && up(dp)) { s.dir = { range: 0.5 }; s.detail = `${txt}: walls closing in, a tighter range.`; }
    else if (!up(dc) && !dn(dc) && !up(dp) && !dn(dp)) { s.dir = { range: 0.5 }; s.detail = `${txt}: walls holding.`; }
    else s.detail = `${txt}: one wall moved.`;
  });

  // 2. Gamma strength vs the last sessions
  const hist = (prior?.hist || []).map((h) => h.groups?.[PRIOR_GROUP[horizon]]?.total).filter((v) => Number.isFinite(v));
  add('gstr', 'Gamma strength vs recent sessions', ALL, lv?.total && hist.length >= 3, 'Needs 3+ archived prior sessions.', (s) => {
    const m = median(hist.map(Math.abs)), z = lv.total / (m || 1), txt = `Net gamma ${z >= 0 ? '' : '−'}${Math.abs(z).toFixed(1)}× its ${hist.length}-session median`;
    if (z >= 1.5) { s.dir = { range: 0.75, move: -0.5 }; s.vol = { short: 0.5 }; s.detail = `${txt}: unusually strong long gamma, a pin is likely.`; }
    else if (z > 0 && z <= 0.5) { s.dir = { move: 0.5 }; s.detail = `${txt}: long gamma but thin, little to hold price.`; }
    else if (z <= -1) { s.dir = { move: 0.75, range: -0.5 }; s.vol = { long: 0.5 }; s.detail = `${txt}: strong short gamma, moves can run.`; }
    else s.detail = `${txt}: normal.`;
  });

  // 3. Share of gamma expiring today
  const dly = all?.daily, mon = all?.monthly;
  add('odte', 'Share of gamma expiring today', D, dly?.total && mon?.total && Number.isFinite(dly.totC) && Number.isFinite(mon.totC), 'Needs daily and monthly levels.', (s) => {
    const share = (Math.abs(dly.totC) + Math.abs(dly.totP)) / (Math.abs(mon.totC) + Math.abs(mon.totP) || 1), txt = `${pct(share)} of gamma within 35 days expires today`;
    if (share >= 0.4 && dly.regime === 'positive') { s.dir = { range: 0.5 }; s.vol = { short: 0.5 }; s.detail = `${txt}, long gamma: strong intraday pin and fast decay.`; }
    else if (share >= 0.4) { s.dir = { move: 0.5 }; s.detail = `${txt}, short gamma: today's hedging can push moves.`; }
    else s.detail = `${txt}.`;
  });

  // 4. Fresh positioning: strikes where today's volume exceeds open interest
  const ex = lv?.exps || [];
  add('fresh', 'Fresh positioning (volume > open interest)', DW, mkt && ex.length && sm, 'Needs the option chain.', (s) => {
    let tot = 0, fc = 0, fp = 0, top = null;
    for (const e of ex) {
      const x = mkt.byExp.get(e);
      if (!x) continue;
      for (const o of [...x.calls.values(), ...x.puts.values()]) tot += o.vol > 0 ? o.vol : 0;
    }
    const minVol = 0.01 * tot;
    for (const e of ex) {
      const x = mkt.byExp.get(e);
      if (!x) continue;
      for (const o of [...x.calls.values(), ...x.puts.values()]) {
        if (!(o.vol > (o.oi || 0)) || o.vol < minVol || Math.abs(o.k - S) > 2.5 * sm) continue;
        if (o.type === 'C' && o.k >= S) fc += o.vol; else if (o.type === 'P' && o.k <= S) fp += o.vol; else continue;
        if (!top || o.vol > top.vol) top = o;
      }
    }
    if (!tot || fc + fp < 0.05 * tot) { s.detail = 'No strike with fresh volume above open interest yet.'; return; }
    const net = (fc - fp) / (fc + fp), txt = `Fresh out-of-the-money volume ${pct(fc / (fc + fp))} calls / ${pct(fp / (fc + fp))} puts; biggest ${top.k} ${top.type === 'C' ? 'call' : 'put'} (${top.vol.toLocaleString()} vs ${(top.oi || 0).toLocaleString()} OI)`;
    if (net > 0.3) { s.dir = side(1, 0.5); s.detail = `${txt}: new upside bets.`; }
    else if (net < -0.3) { s.dir = side(-1, 0.5); s.detail = `${txt}: new downside bets or hedges.`; }
    else s.detail = `${txt}: balanced.`;
  });

  // 5. Charm and vanna: the dealer hedging that time and volatility alone force
  const sizeOk = mkt && ex.length && iv?.atm;
  const flowVote = (s, buy, base, what) => {
    const r = buy / (base || 1), txt = `${what}: dealers ${buy >= 0 ? 'buy' : 'sell'} about ${Math.abs(Math.round(buy)).toLocaleString()} shares (${Math.abs(r).toFixed(2)}× a 1σ gamma hedge)`;
    if (r > 0.25) { s.dir = side(1, 0.5); s.detail = `${txt}: supportive.`; }
    else if (r < -0.25) { s.dir = side(-1, 0.5); s.detail = `${txt}: a headwind.`; }
    else s.detail = `${txt}: small.`;
  };
  add('charm', 'Charm (time decay hedging)', ALL, sizeOk, 'Needs the option chain.', (s) => {
    const closeT = horizon === 'daily' ? Math.max(yearsTo(ex[0]) / 2, 1e-6) : 1 / 252; // half the time left today, or a session
    const before = dealerDelta(mkt, ex, S), after = dealerDelta(mkt, ex, S, { dt: closeT });
    flowVote(s, -(after - before), gammaShares(mkt, ex, S, iv.atm), horizon === 'daily' ? 'Into the close' : 'Over the next session');
  });
  add('vanna', 'Vanna (volatility hedging)', ALL, sizeOk && vix?.chg != null && vix.day === ip?.sessionDate, 'Needs the chain and today\'s VIX change.', (s) => {
    const m = vix.chg < 0 ? 0.95 : 1.05, before = dealerDelta(mkt, ex, S), after = dealerDelta(mkt, ex, S, { volMul: m });
    flowVote(s, -(after - before), gammaShares(mkt, ex, S, iv.atm), `If IV keeps ${vix.chg < 0 ? 'falling' : 'rising'} 5% (VIX ${vix.chg >= 0 ? '+' : ''}${pct(vix.chg, 1)} today)`);
  });

  // 6. Skew shift since the prior close (same expiration)
  const ps = prior?.last?.skew?.[env.exp];
  add('skewchg', 'Put skew change since prior close', ALL, iv && Number.isFinite(ps) && Number.isFinite(iv.skew), 'Needs the prior session\'s chain with this expiration.', (s) => {
    const d = iv.skew - ps, txt = `1σ skew ${pct(ps, 1)} → ${pct(iv.skew, 1)}`;
    if (d > 0.01) { s.dir = { ...side(-1, 0.5), move: 0.5 }; s.detail = `${txt}: puts bid up, demand for protection.`; }
    else if (d < -0.01) { s.dir = side(1, 0.5); s.detail = `${txt}: protection being sold.`; }
    else s.detail = `${txt}: steady.`;
  });

  // 7. Today's expiration vs the next one
  const nx = mkt?.exps?.find((e) => e > (lv?.exps?.[0] || ''));
  add('fnext', '0DTE vs next-day IV', D, mkt && lv?.exps?.length && nx, 'Needs two expirations.', (s) => {
    const a = mkt.byExp.get(lv.exps[0])?.atmIv, b = mkt.byExp.get(nx)?.atmIv, r = a / b, txt = `Today ${pct(a, 1)} vs ${nx} ${pct(b, 1)} (${r.toFixed(2)}×)`;
    if (r > 1.1) { s.dir = { move: 0.5 }; s.vol = { long: 0.5 }; s.detail = `${txt}: a move is priced for today.`; }
    else if (r < 0.85) { s.dir = { range: 0.5 }; s.vol = { short: 0.5 }; s.detail = `${txt}: a quiet day is priced.`; }
    else s.detail = `${txt}.`;
  });

  // 8. Put/call volume vs recent sessions
  const pcs = (prior?.hist || []).map((h) => h.pc).filter((v) => v > 0);
  add('pcvol', 'Put/call volume vs recent sessions', DW, mkt && pcs.length >= 3, 'Needs 3+ archived prior sessions.', (s) => {
    let cv = 0, pv = 0;
    for (const x of mkt.byExp.values()) { for (const o of x.calls.values()) cv += o.vol > 0 ? o.vol : 0; for (const o of x.puts.values()) pv += o.vol > 0 ? o.vol : 0; }
    if (!cv) { s.na = true; s.detail = 'No volume yet.'; return; }
    const r = pv / cv, m = median(pcs), z = r / m, txt = `Put/call volume ${r.toFixed(2)} vs ${m.toFixed(2)} median`;
    if (z > 1.25) { s.dir = side(-1, 0.5); s.detail = `${txt}: heavy put buying.`; }
    else if (z < 0.8) { s.dir = side(1, 0.5); s.detail = `${txt}: call-heavy.`; }
    else s.detail = `${txt}: normal.`;
  });

  // 10. Expected move used so far
  const em = quant?.em ?? all?.daily?.em;
  add('emused', 'Expected move used so far', D, ip?.today && em > 0, "Needs today's range and the 0DTE straddle.", (s) => {
    const u = (ip.today.high - ip.today.low) / em, txt = `Today's range ${$p(ip.today.high - ip.today.low)} = ${pct(u)} of the ±${em.toFixed(2)} expected move`;
    if (u >= 0.6) { s.dir = { move: 0.5 }; s.vol = { long: 0.5 }; s.detail = `${txt}: a lot used early, trend-day risk.`; }
    else if (u <= 0.25) { s.dir = { range: 0.5 }; s.detail = `${txt}: quiet so far.`; }
    else s.detail = `${txt}.`;
  });

  // 12. QQQ vs SPY strength today
  const q = idx?.qqq;
  add('qrel', 'QQQ vs SPY strength today', DW, env.symbol === 'SPY' && q?.spot && q.prevClose && ip?.prevClose, 'Needs QQQ and SPY prior closes (SPY chart only).', (s) => {
    const a = S / ip.prevClose - 1, b = q.spot / q.prevClose - 1, txt = `SPY ${a >= 0 ? '+' : ''}${pct(a, 2)}, QQQ ${b >= 0 ? '+' : ''}${pct(b, 2)}`;
    if (a > 0 && b > a) { s.dir = side(1, 0.5); s.detail = `${txt}: tech leading the rise.`; }
    else if (a < 0 && b < a) { s.dir = side(-1, 0.5); s.detail = `${txt}: tech leading the drop.`; }
    else if (a * b < 0) { s.dir = { range: 0.5 }; s.detail = `${txt}: moving in opposite directions, rotation.`; }
    else s.detail = `${txt}: tech lagging.`;
  });

  // 13. Relative volume so far today (5-minute bars vs the same time on prior days)
  add('rvol', 'Relative volume so far', D, env.bars?.candles?.length, 'Needs 5-minute bars.', (s) => {
    const off = env.bars.gmtoffset || 0, days = new Map();
    for (const c of env.bars.candles) {
      const t = c.time + off, d = new Date(t * 1000).toISOString().slice(0, 10), m = Math.floor((t % 86400) / 60);
      if (!days.has(d)) days.set(d, []);
      days.get(d).push([m, c.volume || 0]);
    }
    const keys = [...days.keys()].sort(), today = days.get(keys.at(-1)), now = today.at(-1)[0];
    const sum = (a) => a.filter(([m]) => m <= now).reduce((x, [, v]) => x + v, 0);
    const prev = keys.slice(0, -1).slice(-5).map((k) => sum(days.get(k))).filter((v) => v > 0);
    if (today.length < 2 || prev.length < 2) { s.na = true; s.detail = 'Needs today and 2+ prior sessions of bars.'; return; }
    const r = sum(today) / (prev.reduce((x, y) => x + y, 0) / prev.length), txt = `Volume ${r.toFixed(2)}× the last ${prev.length} sessions at this time`;
    if (r >= 1.3) { s.dir = { move: 0.5 }; s.detail = `${txt}: active, trend-day risk.`; }
    else if (r <= 0.75) { s.dir = { range: 0.5 }; s.detail = `${txt}: light, range-bound odds.`; }
    else s.detail = `${txt}: normal.`;
  });

  // 14. Calendar
  const day = ip?.sessionDate || new Date(clock()).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  add('cal', 'Market calendar', ALL, true, '', (s) => {
    const e = eventsOn(day), tags = [];
    if (e.fomc) { tags.push('FOMC decision at 2 PM'); if (horizon === 'daily') { s.dir.move = 0.5; s.vol.long = 0.5; } }
    if (e.fomcAfter) tags.push('day after FOMC');
    if (e.quad) tags.push('quarterly (quad witching) expiration'); else if (e.opexDay) tags.push('monthly options expiration');
    if ((e.opexDay && horizon === 'daily') || (e.opexWeek && horizon === 'weekly')) s.dir.range = Math.max(s.dir.range || 0, 0.5);
    if (e.opexWeek && !e.opexDay) tags.push('monthly expiration week');
    if (e.nfp) tags.push('jobs report day');
    if (e.cpi) tags.push('CPI day');
    if (e.monthEnd) tags.push('month end');
    tags.push(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][e.dow]);
    s.detail = `${tags.join(' · ')}.`;
  });

  return out;
}
