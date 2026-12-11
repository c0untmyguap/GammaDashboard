// Confluence engine. Gamma levels are the backbone; VWAP / anchored VWAP, implied-vs-realized
// volatility, skew, term structure, VIX rank and learned level behavior confirm or reject a trade.
//
// Every signal votes on four directional theses (bull, bear, range, move) and two volatility
// stances (short = sell premium, long = buy premium), each in [-1, 1]. A strategy template has a
// bias + vol stance; a signal is a confluence for it when its combined vote is >= 0.5 and a
// conflict when <= -0.5. A trade needs >= minConfluence confluences (default 3) for conviction.
import { positionAt, netCost } from './strategies.js';
import { yearsTo, clock } from './math.js';
import { LEVEL_DEFS } from './levels.js';
import { flowSignals } from './flow.js';
import { extraSignals } from './extra.js';

// Watch-only signals: shown, logged and ranked, but they never count for or against a trade. To let the bot use one,
// delete its id here once the confluence ranker shows it holds up. avwap and vtrend are here because they overlap
// session VWAP: the three used to count as three confluences for what is mostly one reading.
export const WATCH = new Set(['avwap', 'vtrend', 'orb', 'pday', 'gap', 'vixday', 'rsi', 'gagree', 'dgex', 'emzone', 'nextg',
  // added for the learner to test (extra.js)
  'wallmig', 'gstr', 'odte', 'fresh', 'charm', 'vanna', 'skewchg', 'fnext', 'pcvol', 'emused', 'qrel', 'rvol', 'cal']);

const H = { daily: 'Intraday', weekly: 'Weekly', monthly: 'Monthly' };
const lbl = (id) => LEVEL_DEFS.find((d) => d.id === id)?.label || id;
const pct = (v, d = 2) => `${(v * 100).toFixed(d)}%`;
const $p = (v) => (+v).toFixed(2);

function sig(id, name, horizons) { return { id, name, horizons, dir: {}, vol: {}, detail: '', na: false }; }

// Multi-timeframe level clusters: levels from 2+ of daily/weekly/monthly within 0.25% of each other.
export function stackedLevels(all, S, extra = []) {
  const pts = [...extra];
  for (const [g, tag] of [['daily', 'D'], ['weekly', 'W'], ['monthly', 'M']]) {
    const r = all[g];
    if (!r) continue;
    for (const id of ['P1', 'P2', 'CW', 'PW', 'N1', 'FLIP']) if (r.levels[id]) pts.push({ p: r.levels[id].price, id, tag });
  }
  pts.sort((a, b) => a.p - b.p);
  const clusters = [];
  for (const pt of pts) {
    const c = clusters[clusters.length - 1];
    if (c && pt.p / c.lo - 1 < 0.0025) { c.items.push(pt); c.hi = pt.p; } else clusters.push({ lo: pt.p, hi: pt.p, items: [pt] });
  }
  return clusters
    .map((c) => ({ ...c, price: c.items.reduce((a, b) => a + b.p, 0) / c.items.length, tfs: new Set(c.items.map((i) => i.tag)) }))
    .filter((c) => c.tfs.size >= 2)
    .map((c) => ({ ...c, label: [...new Set(c.items.map((i) => `${lbl(i.id)} ${i.tag}`))].join(' + '), side: c.price < S ? 'support' : 'resistance', dist: (c.price - S) / S }));
}

// SPX gamma levels for this horizon, translated into the traded symbol's prices (SPY = SPX x ratio).
// env.idx = { spx, es, qqq: /api/gamma summaries, map: price ratio or null when the symbol isn't SPY }
export function idxPoints(env, ids = ['P1', 'P2', 'CW', 'PW', 'N1', 'FLIP']) {
  const g = env.idx?.spx?.groups?.[env.horizon];
  const k = env.idx?.map;
  if (!g || !k) return [];
  return ids.filter((id) => g.levels[id] != null).map((id) => ({ p: g.levels[id] * k, id, tag: 'SPX', native: g.levels[id] }));
}

// env: { S, horizon, lv, all, ip (intraday profile), iv (ivProfile), rv, vix, mem (level stats), sm (1-sigma move $), idx, symbol }
export function buildSignals(env) {
  const { S, horizon, lv, all, ip, iv, rv, vix, mem, sm } = env;
  const L = (id) => lv?.levels[id]?.price;
  const out = [];

  // 1. Gamma regime — the main truth
  let s = sig('regime', 'Gamma regime', ['daily', 'weekly', 'monthly']);
  if (lv.regime === 'positive') { s.dir = { range: 1, move: -1 }; s.vol = { short: 0.5 }; s.detail = `Dealers long gamma (${H[horizon]} levels): hedging dampens moves, favors ranges/pins.`; }
  else { s.dir = { move: 1, range: -1 }; s.vol = { long: 0.5 }; s.detail = `Dealers short gamma (${H[horizon]} levels): hedging amplifies moves, favors directional/long-vol.`; }
  out.push(s);

  // 2. Spot vs gamma flip
  s = sig('flip', 'Spot vs gamma flip', ['daily', 'weekly', 'monthly']);
  if (lv.flip == null) { s.na = true; s.detail = 'No flip within ±8%.'; }
  else {
    const d = S / lv.flip - 1;
    if (Math.abs(d) < 0.0015) { s.dir = { move: 0.5 }; s.detail = `Sitting on the flip ${$p(lv.flip)}: regime can switch either way.`; }
    else if (d > 0) { s.dir = { bull: 0.75, bear: -0.75 }; s.detail = `${pct(d)} above flip ${$p(lv.flip)}: dealers buy dips into it.`; }
    else { s.dir = { bear: 0.75, bull: -0.75, move: 0.25 }; s.detail = `${pct(-d)} below flip ${$p(lv.flip)}: below it selling tends to accelerate.`; }
  }
  out.push(s);

  // 3. Location vs walls
  s = sig('walls', 'Location vs walls', ['daily', 'weekly', 'monthly']);
  const cw = L('CW'), pw = L('PW'), tol = 0.35 * sm;
  if (!cw || !pw) { s.na = true; s.detail = 'Walls unavailable.'; }
  else if (S < pw) { s.dir = { bear: 1, move: 0.5, range: -1 }; s.detail = `Below put wall ${pw}: support broken.`; }
  else if (S > cw) { s.dir = { bull: 1, move: 0.5, range: -1 }; s.detail = `Above call wall ${cw}: resistance broken.`; }
  else if (S - pw <= tol) { s.dir = { bull: 1, bear: -0.5 }; s.detail = `Within ${$p(S - pw)} of put wall ${pw} (support).`; }
  else if (cw - S <= tol) { s.dir = { bear: 1, bull: -0.5 }; s.detail = `Within ${$p(cw - S)} of call wall ${cw} (resistance).`; }
  else { s.dir = { range: 0.75 }; s.detail = `Inside the ${pw}–${cw} wall range.`; }
  out.push(s);

  // 4. Multi-timeframe stacked levels (+ SPX levels translated to this symbol)
  s = sig('stack', 'Stacked levels (D/W/M/SPX)', ['daily', 'weekly', 'monthly']);
  const st = stackedLevels(all, S, idxPoints(env)).filter((c) => Math.abs(c.price - S) <= sm);
  const sup = st.filter((c) => c.side === 'support').sort((a, b) => b.price - a.price)[0];
  const res = st.filter((c) => c.side === 'resistance').sort((a, b) => a.price - b.price)[0];
  const pin = st.find((c) => Math.abs(c.dist) < 0.0015 && c.items.some((i) => i.id === 'P1'));
  if (pin) { s.dir = { range: 1 }; s.detail = `Spot on a stacked magnet: ${pin.label} @ ${$p(pin.price)}.`; }
  else if (sup && res) { s.dir = { range: 1 }; s.detail = `Boxed in: support ${sup.label} @ ${$p(sup.price)}, resistance ${res.label} @ ${$p(res.price)}.`; }
  else if (sup) { s.dir = { bull: 1 }; s.detail = `Stacked support below: ${sup.label} @ ${$p(sup.price)}.`; }
  else if (res) { s.dir = { bear: 1 }; s.detail = `Stacked resistance above: ${res.label} @ ${$p(res.price)}.`; }
  else { s.na = true; s.detail = 'No multi-timeframe level within 1σ.'; }
  out.push(s);

  // 4b-4d. Index gamma: SPX (and /ES = SPX + basis) carries the big-money hedging flows; QQQ for tech.
  const idx = env.idx || {};
  const gS = idx.spx?.groups?.[horizon], gE = idx.es?.groups?.[horizon];
  const esTxt = (v) => (idx.es?.basis != null && v != null ? ` (ES ≈ ${(v + idx.es.basis).toFixed(0)})` : '');
  const native = ['SPX', 'ES'].includes(env.symbol);
  s = sig('spx', 'SPX / ES gamma regime', ['daily', 'weekly', 'monthly']);
  if (native || !gS) { s.na = true; s.detail = native ? 'Already the traded index (see Gamma regime).' : 'SPX gamma unavailable.'; }
  else if (gS.regime === 'positive') { s.dir = { range: 1, move: -0.5 }; s.vol = { short: 0.5 }; s.detail = `SPX dealers are long gamma on ${H[horizon].toLowerCase()} expirations: index hedging dampens moves.`; }
  else { s.dir = { move: 1, range: -0.5 }; s.vol = { long: 0.5 }; s.detail = `SPX dealers are short gamma on ${H[horizon].toLowerCase()} expirations: index hedging amplifies moves.`; }
  out.push(s);

  s = sig('spxloc', 'SPX / ES location', ['daily', 'weekly', 'monthly']);
  if (native || !gS) { s.na = true; s.detail = native ? 'Already the traded index (see flip and walls).' : 'SPX gamma unavailable.'; }
  else {
    const X = idx.spx.spot, f = gS.flip, xcw = gS.levels.CW, xpw = gS.levels.PW, xtol = 0.35 * sm * (X / S);
    if (xpw && X < xpw) { s.dir = { bear: 1, move: 0.5, range: -1 }; s.detail = `SPX ${X.toFixed(0)} is below its put wall ${xpw}${esTxt(xpw)}: index support broken.`; }
    else if (xcw && X > xcw) { s.dir = { bull: 1, move: 0.5, range: -1 }; s.detail = `SPX ${X.toFixed(0)} is above its call wall ${xcw}${esTxt(xcw)}: index resistance broken.`; }
    else if (xpw && X - xpw <= xtol) { s.dir = { bull: 1, bear: -0.5 }; s.detail = `SPX ${X.toFixed(0)} is sitting on its put wall ${xpw}${esTxt(xpw)} (support).`; }
    else if (xcw && xcw - X <= xtol) { s.dir = { bear: 1, bull: -0.5 }; s.detail = `SPX ${X.toFixed(0)} is pressing its call wall ${xcw}${esTxt(xcw)} (resistance).`; }
    else if (f && X > f) { s.dir = { bull: 0.75, bear: -0.5 }; s.detail = `SPX ${X.toFixed(0)} is ${pct(X / f - 1)} above its gamma flip ${f.toFixed(0)}${esTxt(f)}.`; }
    else if (f) { s.dir = { bear: 0.75, bull: -0.5 }; s.detail = `SPX ${X.toFixed(0)} is ${pct(1 - X / f)} below its gamma flip ${f.toFixed(0)}${esTxt(f)}: selling can accelerate.`; }
    else { s.na = true; s.detail = 'No SPX flip in range.'; }
  }
  out.push(s);

  s = sig('qqq', 'QQQ gamma (tech)', ['daily', 'weekly', 'monthly']);
  const gQ = idx.qqq?.groups?.[horizon];
  if (env.symbol === 'QQQ' || !gQ) { s.na = true; s.detail = env.symbol === 'QQQ' ? 'Already the traded symbol.' : 'QQQ gamma unavailable.'; }
  else {
    const Q = idx.qqq.spot, f = gQ.flip, above = f != null && Q >= f;
    if (gQ.regime === 'positive' && above) { s.dir = { bull: 0.5, range: 0.5 }; s.detail = `QQQ ${Q.toFixed(2)} long gamma and above its flip ${f.toFixed(2)}: tech supported.`; }
    else if (gQ.regime === 'positive') { s.dir = { range: 0.5 }; s.detail = `QQQ long gamma but below its flip ${f?.toFixed(2) ?? '—'}: contained.`; }
    else if (!above) { s.dir = { bear: 0.75, move: 0.5 }; s.detail = `QQQ ${Q.toFixed(2)} short gamma and below its flip ${f?.toFixed(2) ?? '—'}: tech is a drag.`; }
    else { s.dir = { move: 0.5 }; s.detail = `QQQ short gamma but above its flip ${f.toFixed(2)}: volatile either way.`; }
  }
  out.push(s);

  // 5. Session VWAP
  s = sig('vwap', 'Session VWAP', ['daily', 'weekly']);
  if (!ip) { s.na = true; s.detail = 'Intraday candles unavailable.'; }
  else {
    const z = (S - ip.vwap) / (ip.vwapSd || 1);
    if (Math.abs(z) < 0.15) { s.dir = { range: 0.5 }; s.detail = `At VWAP ${$p(ip.vwap)}: balanced.`; }
    else if (z > 0) { s.dir = { bull: 1, bear: -1 }; s.detail = `Above VWAP ${$p(ip.vwap)}: buyers in control.`; }
    else { s.dir = { bear: 1, bull: -1 }; s.detail = `Below VWAP ${$p(ip.vwap)}: sellers in control.`; }
  }
  out.push(s);

  // 6. 2-day anchored VWAP
  s = sig('avwap', '2-day anchored VWAP', ['daily', 'weekly', 'monthly']);
  if (!ip) { s.na = true; s.detail = 'Intraday candles unavailable.'; }
  else if (S >= ip.avwap2) { s.dir = { bull: 1, bear: -0.5 }; s.detail = `Above 2D AVWAP ${$p(ip.avwap2)}: 2-day buyers are in profit.`; }
  else { s.dir = { bear: 1, bull: -0.5 }; s.detail = `Below 2D AVWAP ${$p(ip.avwap2)}: 2-day buyers are trapped.`; }
  out.push(s);

  // 7. VWAP trend: session VWAP vs 2D anchored VWAP
  s = sig('vtrend', 'VWAP vs 2D AVWAP', ['daily', 'weekly']);
  if (!ip) { s.na = true; s.detail = 'Intraday candles unavailable.'; }
  else if (ip.vwap > ip.avwap2) { s.dir = { bull: 0.75 }; s.detail = `Session VWAP ${$p(ip.vwap)} above 2D AVWAP ${$p(ip.avwap2)}: value rising.`; }
  else { s.dir = { bear: 0.75 }; s.detail = `Session VWAP ${$p(ip.vwap)} below 2D AVWAP ${$p(ip.avwap2)}: value falling.`; }
  out.push(s);

  // 8. VWAP x gamma-level confluence zones
  s = sig('zone', 'VWAP ≈ gamma level', ['daily', 'weekly']);
  const zones = vwapZones(env);
  const zSup = zones.filter((z) => z.p < S && S - z.p <= 0.5 * sm).sort((a, b) => b.p - a.p)[0];
  const zRes = zones.filter((z) => z.p > S && z.p - S <= 0.5 * sm).sort((a, b) => a.p - b.p)[0];
  if (!ip) { s.na = true; s.detail = 'Intraday candles unavailable.'; }
  else if (zSup && !zRes) { s.dir = { bull: 1 }; s.detail = `Support zone ${$p(zSup.p)}: ${zSup.label}.`; }
  else if (zRes && !zSup) { s.dir = { bear: 1 }; s.detail = `Resistance zone ${$p(zRes.p)}: ${zRes.label}.`; }
  else if (zSup && zRes) { s.dir = { range: 1 }; s.detail = `Between zones ${$p(zSup.p)} and ${$p(zRes.p)}.`; }
  else { s.na = true; s.detail = 'No VWAP lines up with a gamma level nearby.'; }
  out.push(s);

  // 9. Implied vs realized volatility
  s = sig('ivrv', 'IV vs realized', ['daily', 'weekly', 'monthly']);
  if (!iv || !rv) { s.na = true; s.detail = 'Need IV and realized vol.'; }
  else {
    const r = iv.atm / rv;
    if (r > 1.15) { s.vol = { short: 1, long: -1 }; s.detail = `ATM IV ${pct(iv.atm, 1)} vs realized ${pct(rv, 1)} (${r.toFixed(2)}×): options rich, sell premium.`; }
    else if (r < 0.9) { s.vol = { long: 1, short: -1 }; s.detail = `ATM IV ${pct(iv.atm, 1)} vs realized ${pct(rv, 1)} (${r.toFixed(2)}×): options cheap, buy premium.`; }
    else { s.detail = `ATM IV ${pct(iv.atm, 1)} vs realized ${pct(rv, 1)} (${r.toFixed(2)}×): fairly priced.`; }
  }
  out.push(s);

  // 10. VIX rank
  s = sig('vix', 'VIX rank (1y)', ['daily', 'weekly', 'monthly']);
  if (!vix) { s.na = true; s.detail = 'VIX history unavailable.'; }
  else if (vix.rank > 0.5) { s.vol = { short: 1 }; s.detail = `VIX ${vix.value.toFixed(2)} at ${pct(vix.rank, 0)} of its 1y range: premium elevated.`; }
  else if (vix.rank < 0.2) { s.vol = { long: 0.75, short: -0.5 }; s.detail = `VIX ${vix.value.toFixed(2)} at ${pct(vix.rank, 0)} of its 1y range: premium cheap.`; }
  else { s.detail = `VIX ${vix.value.toFixed(2)} at ${pct(vix.rank, 0)} of its 1y range: neutral.`; }
  out.push(s);

  // 11. Put skew
  s = sig('skew', 'Put skew (1σ)', ['daily', 'weekly', 'monthly']);
  if (!iv) s.na = true;
  else if (iv.skew > 0.02) { s.dir = { bull: 0.75 }; s.detail = `1σ puts ${pct(iv.putIv, 1)} vs calls ${pct(iv.callIv, 1)}: downside protection is rich, selling put spreads gets paid.`; }
  else if (iv.skew < 0) { s.dir = { bear: 0.5 }; s.detail = `Calls priced over puts (${pct(iv.callIv, 1)} vs ${pct(iv.putIv, 1)}): unusual upside demand.`; }
  else s.detail = `1σ puts ${pct(iv.putIv, 1)} vs calls ${pct(iv.callIv, 1)}: normal skew.`;
  out.push(s);

  // 12. Term structure
  s = sig('term', 'Term structure', ['daily', 'weekly', 'monthly']);
  if (!iv?.frontIv) s.na = true;
  else if (iv.term > 1.03) { s.dir = { move: 1, range: -0.5 }; s.vol = { long: 0.5 }; s.detail = `Front IV ${pct(iv.frontIv, 1)} above 30d ${pct(iv.backIv, 1)} (inverted): near-term stress.`; }
  else if (iv.term < 0.92) { s.dir = { range: 0.5 }; s.vol = { short: 0.5 }; s.detail = `Front IV ${pct(iv.frontIv, 1)} below 30d ${pct(iv.backIv, 1)} (contango): calm near term.`; }
  else s.detail = `Front IV ${pct(iv.frontIv, 1)} vs 30d ${pct(iv.backIv, 1)}: flat.`;
  out.push(s);

  // 13. Intraday character from recent 5m bars
  s = sig('character', 'Intraday character', ['daily']);
  if (!ip) s.na = true;
  else if (ip.autocorr < -0.05 || ip.vwapCrosses >= 4) { s.dir = { range: 0.75 }; s.detail = `Choppy: ${ip.vwapCrosses.toFixed(1)} VWAP crosses/session, autocorrelation ${ip.autocorr.toFixed(2)}.`; }
  else if (ip.autocorr > 0.05 && ip.vwapCrosses < 3) { s.dir = { move: 0.75 }; s.detail = `Trending: ${ip.vwapCrosses.toFixed(1)} VWAP crosses/session, autocorrelation ${ip.autocorr.toFixed(2)}.`; }
  else s.detail = `Mixed: ${ip.vwapCrosses.toFixed(1)} VWAP crosses/session, autocorrelation ${ip.autocorr.toFixed(2)}.`;
  out.push(s);

  // 14. Learned level behavior from real sessions
  s = sig('memory', 'Level memory (real sessions)', ['daily', 'weekly']);
  if (!mem || mem.n < 5) { s.na = true; s.detail = `Collecting sessions (${mem?.n ?? 0}/5). Open the app each trading day.`; }
  else {
    const parts = [];
    if (lv.regime === 'positive' && mem.towardRate >= 0.6) { s.dir.range = 1; parts.push(`price closed nearer P1 in ${pct(mem.towardRate, 0)} of ${mem.n} sessions`); }
    if (pw && S - pw <= tol && mem.pwHoldRate != null && mem.pwHoldRate >= 0.65) { s.dir.bull = 1; parts.push(`put wall held ${pct(mem.pwHoldRate, 0)} of ${mem.pwTests} tests`); }
    if (cw && cw - S <= tol && mem.cwHoldRate != null && mem.cwHoldRate >= 0.65) { s.dir.bear = 1; parts.push(`call wall held ${pct(mem.cwHoldRate, 0)} of ${mem.cwTests} tests`); }
    s.detail = parts.length ? `${parts.join('; ')}.` : `No strong edge yet across ${mem.n} sessions.`;
  }
  out.push(s);

  out.push(...priceSignals(env), ...gammaWatch(env), ...quantSignals(env), ...extraSignals(env));
  for (const x of out) if (WATCH.has(x.id) && !x.na) { x.raw = x.dir; x.dir = {}; x.na = true; x.watch = true; x.detail += ' Watching only: not counted.'; }

  // SPX intraday flow (P/C divergence, AG/NG shifts, power strike); each is n/a until its own results earn a vote
  out.push(...flowSignals(env.flow));

  return out.filter((x) => x.horizons.includes(horizon));
}

// Price-structure signals: opening range, prior day's levels, overnight gap, VIX direction today, RSI.
function priceSignals(env) {
  const { S, horizon, ip, iv, vix } = env, D = ['daily'], DW = ['daily', 'weekly'], out = [];
  const side = (d, v) => (d > 0 ? { bull: v, bear: -v } : { bear: v, bull: -v });
  const add = (id, name, hs, ready, why, fn) => { const s = sig(id, name, hs); if (ready) fn(s); else { s.na = true; s.detail = why; } out.push(s); };

  add('orb', 'Opening range (30 min)', D, ip?.or, 'Opening range not finished yet.', (s) => {
    const { high, low, after } = ip.or, up = after.length > 1 && after.every((c) => c > high) && S > high, dn = after.length > 1 && after.every((c) => c < low) && S < low;
    if (up || dn) { s.dir = side(up ? 1 : -1, 0.75); s.detail = `Broke ${up ? 'above' : 'below'} the opening range ${$p(low)}–${$p(high)} and held for two 15-minute closes.`; }
    else if (S >= low && S <= high) { s.dir = { range: 0.5 }; s.detail = `Inside the opening range ${$p(low)}–${$p(high)}.`; }
    else s.detail = `Outside the opening range ${$p(low)}–${$p(high)}, not held yet.`;
  });

  add('pday', 'Prior day high / low / close', DW, ip?.prev && ip.today && ip.prevClose, 'Prior session unavailable.', (s) => {
    const { high, low } = ip.prev, upTest = ip.today.high >= high, dnTest = ip.today.low <= low;
    if (S > high) { s.dir = side(1, 1); s.detail = `Above yesterday's high ${$p(high)}.`; }
    else if (S < low) { s.dir = side(-1, 1); s.detail = `Below yesterday's low ${$p(low)}.`; }
    else if (upTest !== dnTest) { s.dir = side(upTest ? -1 : 1, 0.75); s.detail = upTest ? `Tested yesterday's high ${$p(high)} and fell back inside.` : `Tested yesterday's low ${$p(low)} and recovered.`; }
    else { s.dir = side(S >= ip.prevClose ? 1 : -1, 0.5); s.detail = `Inside yesterday's range, ${S >= ip.prevClose ? 'above' : 'below'} the close ${$p(ip.prevClose)}.`; }
  });

  add('gap', 'Overnight gap', D, ip?.prevClose && ip.today && iv, "Needs today's open and the prior close.", (s) => {
    const g = ip.open - ip.prevClose, sd = ip.prevClose * iv.atm * Math.sqrt(0.35 / 252), d = Math.sign(g); // about 35% of a day's variance is overnight
    const size = `${d >= 0 ? '+' : '−'}$${Math.abs(g).toFixed(2)} (${(Math.abs(g) / sd).toFixed(1)}× the expected overnight move)`;
    if (Math.abs(g) < 0.5 * sd) { s.dir = { range: 0.5 }; s.detail = `Small gap ${size}.`; }
    else if (d > 0 ? ip.today.low <= ip.prevClose : ip.today.high >= ip.prevClose) { s.dir = side(-d, 0.5); s.detail = `Gap ${size} has filled: the opening move failed.`; }
    else if (d * (S - ip.open) > 0) { s.dir = side(d, 0.75); s.detail = `Gap ${size} unfilled and extending.`; }
    else { s.dir = side(-d, 0.5); s.detail = `Gap ${size} unfilled but fading toward ${$p(ip.prevClose)}.`; }
  });

  add('vixday', 'VIX direction today', D, ip?.prevClose && vix?.chg != null && vix.day === ip.sessionDate, 'No VIX reading for today yet.', (s) => {
    const v = vix.chg, up = S >= ip.prevClose, txt = `VIX ${v >= 0 ? '+' : ''}${pct(v, 1)} with price ${up ? 'up' : 'down'} on the day`;
    if (Math.abs(v) < 0.02) s.detail = `${txt}: no message.`;
    else if (v < 0) { s.dir = side(1, up ? 0.75 : 0.5); s.detail = `${txt}: ${up ? 'confirms the rise' : 'fear fading despite the drop'}.`; }
    else { s.dir = side(-1, up ? 0.5 : 0.75); s.detail = `${txt}: ${up ? 'hedging into the rise, a mismatch' : 'confirms the drop'}.`; }
  });

  const r = horizon === 'daily' ? ip?.rsi15 : env.rsiD, bars = horizon === 'daily' ? '15-minute' : 'daily';
  add('rsi', 'RSI (14)', ['daily', 'weekly', 'monthly'], r != null, 'Not enough bars.', (s) => {
    if (r >= 70) s.dir = side(-1, 0.75); else if (r <= 30) s.dir = side(1, 0.75);
    s.detail = `RSI ${r.toFixed(0)} on ${bars} bars: ${r >= 70 ? 'overbought' : r <= 30 ? 'oversold' : 'neutral'}.`;
  });
  return out;
}

// Agreement between SPY, SPX and QQQ gamma, and the change in 0DTE SPX net GEX since the open.
function gammaWatch(env) {
  const { S, horizon, lv, idx, flow } = env;
  const a = sig('gagree', 'SPY / SPX / QQQ gamma agreement', ['daily', 'weekly', 'monthly']), d = sig('dgex', '0DTE net GEX since open', ['daily']);
  const gx = idx?.spx?.groups?.[horizon], gq = idx?.qqq?.groups?.[horizon];
  if (env.symbol !== 'SPY' || !gx || !gq || [lv.flip, gx.flip, gq.flip].some((f) => f == null)) { a.na = true; a.detail = 'Needs SPY, SPX and QQQ gamma with a flip (SPY chart only).'; }
  else {
    const reg = [lv, gx, gq].map((g) => (g.regime === 'positive' ? 1 : -1)).reduce((x, y) => x + y, 0);
    const flips = [S > lv.flip, idx.spx.spot > gx.flip, idx.qqq.spot > gq.flip].map((x) => (x ? 1 : -1)).reduce((x, y) => x + y, 0);
    if (reg === 3) a.dir.range = 0.75;
    if (reg === -3) a.dir.move = 0.75;
    if (flips === 3) { a.dir.bull = 0.75; a.dir.bear = -0.75; }
    if (flips === -3) { a.dir.bear = 0.75; a.dir.bull = -0.75; }
    a.detail = `Regime: ${reg === 3 ? 'all long gamma' : reg === -3 ? 'all short gamma' : 'mixed'}. Flip: ${flips === 3 ? 'all above' : flips === -3 ? 'all below' : 'mixed'}.`;
  }
  const o = flow?.open, l = flow?.last;
  if (!flow?.live || !o || !l || o.exp !== l.exp || !o.net) { d.na = true; d.detail = 'Needs live SPX flow recorded since the open.'; }
  else {
    const c = (l.net - o.net) / Math.abs(o.net);
    if (c > 0.3) d.dir = { range: 0.5 };
    if (c < -0.3) d.dir = { move: 0.5 };
    d.detail = `Net GEX ${c >= 0 ? 'up' : 'down'} ${pct(Math.abs(c), 0)} since the open. Open interest is fixed during the day, so this reflects price and time, not new positions.`;
  }
  return [a, d];
}

// Quant Levels (a thinkorswim script, reverse-engineered in quant.mjs): AG / P1 / N1 of the next expiration, and
// today's open ± the 0DTE straddle. Both are watch-only until the ranker shows they hold up.
export function quantSignals(env) {
  const { S, ip, all, quant, sm } = env, D = ['daily'];
  const side = (d, v) => (d > 0 ? { bull: v, bear: -v } : { bear: v, bull: -v });
  const z = sig('emzone', 'Open ± 0DTE move', D);
  if (!ip?.open || !quant?.em) { z.na = true; z.detail = "Needs today's open and the 0DTE straddle."; }
  else {
    const d = S - ip.open, a = Math.abs(d), em = quant.em, inner = quant.prevEm ? Math.min(em, quant.prevEm) : null;
    const at = `${d >= 0 ? '+' : '−'}$${a.toFixed(2)} from the open ${$p(ip.open)}, expected move ±${em.toFixed(2)}`;
    if (a >= em) { z.dir = { ...side(-d, 0.5), range: 0.5 }; z.detail = `${at}: beyond it, stretched.`; }
    else if (inner != null && inner < em && a >= inner) { z.dir = side(-d, 0.5); z.detail = `${at}: inside the shaded reaction zone (from yesterday's ±${quant.prevEm.toFixed(2)}).`; }
    else if (a < 0.5 * em) { z.dir = { range: 0.5 }; z.detail = `${at}: within half of it.`; }
    else z.detail = `${at}.`;
  }
  // the set fixed at the previous close (as the script draws it); live next-expiration levels when it isn't archived
  const n = all?.next, live = n && { next: n.exps[0], ag: n.levels.AG?.price, p1: n.levels.P1?.price, n1: n.levels.N1?.price, mp: n.levels.MP?.price };
  const Q = quant?.levels && quant.date === ip?.sessionDate ? quant.levels : live, g = sig('nextg', 'Next-exp gamma (Quant levels)', D);
  if (!Q) { g.na = true; g.detail = 'The next expiration has no open interest yet.'; }
  else {
    const { ag, p1, n1 } = Q, tol = 0.25 * sm, near = (p) => p != null && Math.abs(S - p) <= tol;
    const set = `AG ${ag ?? '—'} · P1 ${p1 ?? '—'} · N1 ${n1 ?? '—'} · max pain ${Q.mp ?? '—'} (${Q.next})`;
    if (near(ag) || near(p1)) { g.dir = { range: 0.75 }; g.detail = `Pinned near ${near(ag) ? `AG ${ag}` : `P1 ${p1}`}. ${set}.`; }
    else if (near(n1)) { g.dir = { move: 0.5 }; g.detail = `At N1 ${n1}: hedging can speed a move through it. ${set}.`; }
    else if (ag != null) { g.dir = side(ag - S, 0.5); g.detail = `AG ${ag} ${ag > S ? 'above' : 'below'} as a magnet. ${set}.`; }
    else g.detail = `${set}.`;
  }
  return [z, g];
}

function vwapZones(env) {
  const { ip, lv, all } = env;
  if (!ip) return [];
  const lines = [['VWAP', ip.vwap], ['2D AVWAP', ip.avwap2]];
  const levels = [];
  for (const [r, tag] of [[lv, ''], ...(all.daily && all.daily !== lv ? [[all.daily, ' D']] : [])]) {
    if (!r) continue;
    for (const id of ['P1', 'P2', 'CW', 'PW', 'N1', 'FLIP']) if (r.levels[id]) levels.push([`${lbl(id)}${tag}`, r.levels[id].price]);
  }
  for (const x of idxPoints(env)) levels.push([`${lbl(x.id)} SPX`, x.p]);
  const zones = [];
  for (const [vn, vp] of lines) {
    const hits = levels.filter(([, p]) => Math.abs(p / vp - 1) < 0.0015);
    if (hits.length) zones.push({ p: (vp + hits[0][1]) / 2, label: `${vn} ${$p(vp)} ≈ ${[...new Set(hits.map((h) => h[0]))].join(', ')}` });
  }
  return zones;
}

// Score one strategy template against the signals.
export function scoreTemplate(t, signals) {
  const conf = [], conflict = [], neutral = [];
  for (const s of signals) {
    if (s.na) continue;
    const v = (s.dir[t.bias] || 0) + (t.vol !== 'flat' ? s.vol[t.vol] || 0 : 0);
    (v >= 0.5 ? conf : v <= -0.5 ? conflict : neutral).push({ ...s, v });
  }
  return { conf, conflict, neutral, net: conf.length - conflict.length };
}

// How the watch-only signals would have voted on a template, had they counted (for the learner's evidence).
export function watchVotes(t, signals) {
  const conf = [], conflict = [];
  for (const s of signals) {
    if (!s.watch) continue;
    const v = (s.raw[t.bias] || 0) + (t.vol !== 'flat' ? s.vol[t.vol] || 0 : 0);
    if (v >= 0.5) conf.push(s.id); else if (v <= -0.5) conflict.push(s.id);
  }
  return { conf, conflict };
}

// Conviction rules. Gamma is the main truth: a trade the gamma regime argues against is vetoed.
// rules: { minConf, maxConflicts, gammaVeto }
export function qualifies(sc, rules) {
  if (rules.gammaVeto && sc.conflict.some((s) => s.id === 'regime')) return false;
  return sc.conf.length >= rules.minConf && sc.conflict.length <= rules.maxConflicts && sc.net > 0;
}

// Wall veto (WATCH-ONLY: flagged and logged, never blocks a trade yet). A directional trade whose short strikes sit beyond
// the nearest wall in its direction needs price to break that wall; when "Location vs walls" also argues against it,
// it is flagged. Added after the Dec 9 daily call butterfly (733 center over the 728 call wall) was stopped out. Turn it
// into a real veto only once the flagged trades keep losing (tally in the daily review; `wall` in backtest trades).
export function wallVeto(t, legs, lv, sc, S) {
  if (!sc.conflict.some((s) => s.id === 'walls')) return null;
  const cw = lv?.levels.CW?.price, pw = lv?.levels.PW?.price;
  const shorts = legs.filter((l) => l.action === 'sell' && l.type !== 'S').map((l) => l.k);
  if (!shorts.length) return null;
  if (t.bias === 'bull' && cw && S < cw && Math.max(...shorts) > cw) return `needs a break above the ${cw} call wall`;
  if (t.bias === 'bear' && pw && S > pw && Math.min(...shorts) < pw) return `needs a break below the ${pw} put wall`;
  return null;
}

// Lean of the signals for one horizon: which thesis has the most support.
export function horizonLean(signals) {
  const tot = { bull: 0, bear: 0, range: 0, move: 0, short: 0, long: 0 };
  for (const s of signals) {
    if (s.na) continue;
    for (const [k, v] of Object.entries(s.dir)) tot[k] += v;
    for (const [k, v] of Object.entries(s.vol)) tot[k] += v;
  }
  const dir = ['bull', 'bear', 'range', 'move'].sort((a, b) => tot[b] - tot[a])[0];
  const vol = tot.short > tot.long + 0.5 ? 'sell premium' : tot.long > tot.short + 0.5 ? 'buy premium' : 'neutral IV';
  return { tot, dir, vol };
}

// Entry plan: price now, fair value from realized vol, and a better trigger at a nearby confluence level.
export function entryPlan(legs, bias, env) {
  const { S, ip, lv, all, iv, rv, sm } = env;
  const now = clock();
  const q = legs.filter((l) => l.type !== 'S').map((l) => l.qty);
  const lot = q.length ? Math.min(...q) : 1;
  const px = (s) => positionAt(legs, s, now).value / (100 * lot);
  const cost = netCost(legs);
  let edge = null, fairIv = null;
  if (iv && rv) {
    const k = rv / iv.atm; // scale the whole smile to realized-vol level
    fairIv = iv.atm * k;
    // compare model-to-model so the edge isolates volatility, not mid-vs-model noise
    const fair = positionAt(legs.map((l) => ({ ...l, iv: l.iv * k })), S, now).value;
    edge = fair - positionAt(legs, S, now).value; // > 0: sold above fair (credit) or bought below fair (debit)
  }
  // candidate trigger prices: VWAP lines + gamma levels within 1 sigma
  const cands = [];
  if (ip) cands.push(['VWAP', ip.vwap], ['2D AVWAP', ip.avwap2]);
  for (const [r, tag] of [[lv, ''], ...(all.daily && all.daily !== lv ? [[all.daily, ' D']] : [])]) {
    if (!r) continue;
    for (const id of ['P1', 'P2', 'CW', 'PW', 'N1', 'FLIP']) if (r.levels[id]) cands.push([`${lbl(id)}${tag}`, r.levels[id].price]);
  }
  for (const x of idxPoints(env)) cands.push([`${lbl(x.id)} SPX ${x.native.toFixed(0)}`, x.p]);
  const near = cands.filter(([, p]) => Math.abs(p - S) <= sm && Math.abs(p / S - 1) > 0.001);
  const group = (side) => {
    const pts = near.filter(([, p]) => (side < 0 ? p < S : p > S)).sort((a, b) => (side < 0 ? b[1] - a[1] : a[1] - b[1]));
    if (!pts.length) return null;
    const first = pts[0][1];
    const same = pts.filter(([, p]) => Math.abs(p / first - 1) < 0.0015);
    return { price: same.reduce((a, b) => a + b[1], 0) / same.length, label: [...new Set(same.map((x) => x[0]))].join(' + '), count: same.length };
  };
  const trig = bias === 'bull' ? group(-1) : bias === 'bear' ? group(1) : null;
  const nowPx = px(S);
  const entryPx = cost / (100 * lot); // market mid
  const edgePerShare = edge == null ? null : edge / (100 * lot);
  const plan = { nowPx, entryPx, lot, edge, edgePerShare, fairPx: edgePerShare == null ? null : entryPx + edgePerShare, fairIv, rv, atm: iv?.atm };
  // limit at the trigger = market mid + model change in spread value (sticky-strike IV)
  if (trig) { plan.trigger = trig; plan.triggerPx = entryPx + (px(trig.price) - nowPx); }
  plan.T = Math.max(...legs.filter((l) => l.type !== 'S').map((l) => yearsTo(l.exp, now)));
  return plan;
}
