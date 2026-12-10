// GammaDesk server: serves the web app, proxies market data, and runs the paper-trading bot.
// Options chain: Schwab real-time (when connected) or CBOE delayed quotes (15-min delay).
// Candles: Yahoo Finance chart API.
// Run: node server.js   ->   http://localhost:5173
//
// Settings come from environment variables or a .env file next to this one (see .env.example):
//   PORT               port to listen on (default 5173)
//   HOST               address to listen on (default: this computer only, or every address when APP_PASSWORD is set)
//   APP_PASSWORD       require this password (HTTP Basic auth, any username) for every page and API call
//   DATA_DIR           folder for the paper account and Schwab sign-in files (default ./data)
//   PAPER=off          don't run the paper-trading bot
//   ARCHIVE=off        don't save daily option chains / bars to DATA_DIR/archive
//   FLOW=off           don't record 3-minute SPX flow snapshots to DATA_DIR/flow
//   DATA_PROVIDER      auto (Schwab when connected, else CBOE; default) | schwab | cboe
//   SCHWAB_APP_KEY, SCHWAB_APP_SECRET, SCHWAB_CALLBACK   Schwab developer app credentials
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildMarket } from './public/js/data.js';
import { computeLevels, groupExps } from './public/js/levels.js';
import { createSchwab } from './schwab.mjs';
import { startArchive } from './archive.mjs';
import { startFlow } from './flow.mjs';
import { startRanker } from './ranker.mjs';
import { startReview } from './review.mjs';
import { startLearner } from './learner.mjs';
import { startBounce } from './bounce.mjs';
import { makeQuant } from './quant.mjs';
import { startQuantCompare } from './quantcompare.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
try { if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env')); } catch (e) { console.error('Could not read .env:', e.message); }
const PORT = process.env.PORT || 5173;
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const PASSWORD = process.env.APP_PASSWORD || '';
// Without a password only this computer can connect. Hosting sites (Render) need every address.
const HOST = process.env.HOST || (PASSWORD || process.env.RENDER ? undefined : '127.0.0.1');
const LOCAL_ONLY = ['localhost', '127.0.0.1', '::1'].includes(HOST);
const UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

const cache = new Map();
const inflight = new Map(); // callers asking for the same thing at once share one request
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  if (inflight.has(key)) return inflight.get(key);
  const p = fn().then((v) => {
    cache.delete(key);
    cache.set(key, { t: Date.now(), v });
    while (cache.size > 150) cache.delete(cache.keys().next().value); // oldest first
    return v;
  }).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// Index options live under a different CBOE file and several option roots (SPX monthlies + SPXW weeklies/dailies).
const CHAIN_SRC = { SPX: { cboe: '_SPX', roots: ['SPX', 'SPXW'] }, NDX: { cboe: '_NDX', roots: ['NDX', 'NDXP'] } };
// Yahoo symbols for candles (^GSPC is unreliable intraday; ^SPX matches CBOE).
const YAHOO = { SPX: '^SPX', ES: 'ES=F', NDX: '^NDX', NQ: 'NQ=F' };

// ---------- data provider: Schwab (real-time) with CBOE (delayed) fallback ----------
const PROVIDER = (process.env.DATA_PROVIDER || 'auto').toLowerCase();
const schwab = createSchwab({
  dir: DATA_DIR,
  appKey: process.env.SCHWAB_APP_KEY,
  appSecret: process.env.SCHWAB_APP_SECRET,
  callback: process.env.SCHWAB_CALLBACK || 'https://127.0.0.1',
});
const useSchwab = () => PROVIDER !== 'cboe' && schwab.connected();
const chainTtl = () => (useSchwab() ? 20_000 : 60_000); // Schwab allows ~120 requests/minute
const getCachedChain = (sym) => cached(`chain:${sym}`, chainTtl(), () => getChain(sym));
let lastFallback = null;

async function getChain(sym) {
  if (sym === 'ES') return getEsChain();
  if (useSchwab()) {
    try { const raw = await schwab.chain(sym); return sym === 'SPX' ? await liveSpxSpot(raw) : raw; } catch (e) {
      lastFallback = { t: Date.now(), sym, error: e.message };
      console.error(`Schwab chain for ${sym} failed, using CBOE: ${e.message}`);
    }
  }
  return getCboeChain(sym);
}

// The $SPX index only prints 9:30-4:00 ET, so overnight and pre-market its quote is last night's. /ES trades nearly
// 24 hours: then SPX spot = live /ES - the ES-SPX basis from the last overlapping bars, so the expected move, flip and
// regime are priced around where SPX will actually open. The index's own last price is kept as index_last.
async function liveSpxSpot(raw) {
  const stale = Date.now() - Date.parse(`${raw.timestamp.replace(' ', 'T')}Z`) > 15 * 60e3;
  if (!stale) return raw;
  try {
    const [es, b] = await Promise.all([cached('quote:/ES', 30_000, () => schwab.quote('/ES')), getEsBasis()]);
    if (!es || !(es.time > Date.now() - 15 * 60e3) || !Number.isFinite(b?.basis)) return raw;
    const spot = Math.round((es.last - b.basis) * 100) / 100;
    return { ...raw, quote: { ...raw.quote, current_price: spot, close: spot, index_last: raw.quote.current_price, spot_from: '/ES - basis' } };
  } catch (e) { console.error(`[spx] live spot from /ES failed: ${e.message}`); return raw; }
}

async function getCboeChain(sym) {
  const src = CHAIN_SRC[sym] || { cboe: sym, roots: [sym] };
  const r = await fetch(`https://cdn.cboe.com/api/global/delayed_quotes/options/${src.cboe}.json`, { headers: UA, signal: AbortSignal.timeout(30e3) });
  if (!r.ok) throw new Error(`CBOE returned ${r.status} for ${sym}`);
  const d = await r.json();
  const { options, ...quote } = d.data;
  const re = new RegExp(`^(?:${src.roots.join('|')})(\\d{6})([CP])(\\d{8})$`);
  const expIndex = new Map();
  const expirations = [];
  const contracts = [];
  for (const o of options) {
    const m = o.option.match(re);
    if (!m) continue; // skips non-standard roots (e.g. binary B1SPY)
    const e = `20${m[1].slice(0, 2)}-${m[1].slice(2, 4)}-${m[1].slice(4, 6)}`;
    if (!expIndex.has(e)) { expIndex.set(e, expirations.length); expirations.push(e); }
    // [expIdx, type, strike, bid, ask, last, iv, oi, volume, delta, gamma]
    contracts.push([expIndex.get(e), m[2], +m[3] / 1000, o.bid, o.ask, o.last_trade_price, o.iv, o.open_interest, o.volume, o.delta, o.gamma]);
  }
  return { symbol: sym, source: 'cboe', delayed: true, timestamp: d.timestamp, quote, expirations, contracts };
}

// ES-SPX basis: median difference of the last 6 matching 5-minute closes of ES=F and ^SPX.
async function getEsBasis() {
  return cached('basis:ES', 60_000, async () => {
    const [es, spx] = await Promise.all([getCandles('ES', '5m'), getCandles('SPX', '5m')]);
    const sp = new Map(spx.candles.map((c) => [c.time, c.close]));
    const diffs = es.candles.filter((c) => sp.has(c.time)).slice(-6).map((c) => c.close - sp.get(c.time)).sort((a, b) => a - b);
    if (!diffs.length) throw new Error('No overlapping ES/SPX bars for the basis');
    const last = es.candles[es.candles.length - 1];
    return { basis: diffs[Math.floor(diffs.length / 2)], es: last.close, esTime: last.time };
  });
}

// CME doesn't publish ES options data for free, so /ES gamma = SPX gamma shifted by the ES-SPX basis.
async function getEsChain() {
  const [spx, b] = await Promise.all([getCachedChain('SPX'), getEsBasis()]);
  const shift = Math.round(b.basis * 4) / 4; // ES ticks in 0.25s
  const q = spx.quote;
  return {
    ...spx, symbol: 'ES', basis: shift,
    // Spot is SPX-equivalent (SPX + basis) so ES levels are exactly SPX levels + basis; es_last is the live future.
    quote: { ...q, symbol: 'ES', current_price: q.current_price + shift, close: q.close + shift, prev_day_close: q.prev_day_close + shift, spx_price: q.current_price, basis: shift, es_last: b.es },
    contracts: spx.contracts.map((c) => { const x = c.slice(); x[2] = c[2] + shift; return x; }),
  };
}

// Compact gamma levels per expiration set, computed server-side (used by the bot, the trader and the index panel).
async function getGamma(sym) {
  return cached(`gamma:${sym}`, 60_000, async () => {
    const raw = await getCachedChain(sym);
    const mkt = buildMarket(raw);
    const groups = {};
    for (const g of ['daily', 'next', 'weekly', 'monthly']) {
      const ex = groupExps(mkt, g, []);
      if (!ex.length) continue;
      const r = computeLevels(mkt, ex);
      if (!r.total) continue; // Schwab sends zero open interest for some index expirations overnight: unknown, not "positive gamma"
      groups[g] = { regime: r.regime, total: r.total, flip: r.flip, em: r.em, exps: ex, levels: Object.fromEntries(Object.entries(r.levels).map(([k, v]) => [k, v.price])) };
    }
    return { symbol: sym, spot: mkt.spot, timestamp: raw.timestamp, basis: raw.basis ?? null, groups };
  });
}

const INTERVALS = { '1m': ['1m', '1d'], '5m': ['5m', '5d'], '15m': ['15m', '1mo'], '15m60': ['15m', '60d'], '5m60': ['5m', '60d'], '1h': ['60m', '3mo'], '1d': ['1d', '1y'] };
async function getCandles(sym, tf) {
  const [interval, range] = INTERVALS[tf] || INTERVALS['5m'];
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(YAHOO[sym] || sym)}?interval=${interval}&range=${range}&includePrePost=false`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20e3) });
  if (!r.ok) throw new Error(`Yahoo returned ${r.status}`);
  const d = await r.json();
  const res = d.chart && d.chart.result && d.chart.result[0];
  if (!res || !res.timestamp) throw new Error('No candle data');
  const q = res.indicators.quote[0];
  const candles = [];
  res.timestamp.forEach((t, i) => {
    if (q.open[i] == null || q.close[i] == null) return;
    candles.push({ time: t, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
  });
  return { symbol: sym, tf, gmtoffset: res.meta.gmtoffset, candles };
}

function readBody(req, limit = 64_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// Optional shared password (HTTP Basic auth; the username is ignored).
function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// Other websites open in your browser must not be able to use this server: not by posting to it, and (when only this
// computer may connect) not by pointing their own name at it.
function fromElsewhere(req) {
  const host = req.headers.host || '';
  if (LOCAL_ONLY && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) return true;
  if (req.method === 'GET' || req.method === 'HEAD' || !req.headers.origin) return false;
  try { return new URL(req.headers.origin).host !== host; } catch { return true; }
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); } // for hosting health checks
  if (fromElsewhere(req)) { res.writeHead(403); return res.end('Forbidden'); }
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="GammaDesk", charset="UTF-8"' });
    return res.end('Password required');
  }
  try {
    if (url.pathname === '/api/source') return sendJson(res, 200, { provider: PROVIDER, active: useSchwab() ? 'schwab' : 'cboe', schwab: schwab.status(), lastFallback });
    if (url.pathname === '/api/schwab/auth-url') {
      if (!schwab.configured()) return sendJson(res, 400, { error: 'Add SCHWAB_APP_KEY and SCHWAB_APP_SECRET to .env, then restart the server.' });
      return sendJson(res, 200, { url: schwab.authUrl() });
    }
    if (url.pathname === '/api/schwab/connect' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const st = await schwab.connect(body.url);
        cache.clear(); // re-fetch chains from Schwab right away
        return sendJson(res, 200, st);
      } catch (e) { return sendJson(res, 400, { error: e.message }); }
    }
    if (url.pathname === '/api/schwab/disconnect' && req.method === 'POST') { cache.clear(); return sendJson(res, 200, schwab.disconnect()); }
    if (url.pathname === '/api/archive') return sendJson(res, 200, archive ? archive.status() : { off: true });
    if (url.pathname === '/api/flow') return sendJson(res, 200, flow.status());
    if (url.pathname === '/api/quant-compare') return sendJson(res, quantCompare ? 200 : 503, quantCompare ? quantCompare.status() : { off: true });
    if (url.pathname === '/api/bounce') {
      const src = url.searchParams.get('src') === 'live' ? 'live' : 'history', min = url.searchParams.get('min') || undefined;
      return sendJson(res, 200, await cached(`bounce:${src}:${min}`, 30 * 60_000, () => bounce.report({ src, min })));
    }
    if (url.pathname === '/api/rank') {
      const q = Object.fromEntries(['src', 'win', 'min'].map((k) => [k, url.searchParams.get(k) || undefined]));
      return sendJson(res, 200, await cached(`rank:${q.src}:${q.win}:${q.min}`, 10 * 60_000, () => ranker.report(q)));
    }
    if (url.pathname === '/api/reviews') return sendJson(res, review ? 200 : 503, review ? review.status() : { error: 'The daily review needs the paper trader.' });
    if (url.pathname === '/api/learning') return sendJson(res, learner ? 200 : 503, learner ? learner.status() : { error: 'Learning needs the paper trader.' });
    if (url.pathname === '/api/paper') {
      if (!trader) return sendJson(res, 503, { error: 'Paper trader is starting' });
      return sendJson(res, 200, trader.snapshot());
    }
    if (url.pathname.startsWith('/api/')) {
      const sym = (url.searchParams.get('symbol') || 'SPY').toUpperCase();
      // ^ prefix allowed for Yahoo index symbols such as ^VIX (candles only)
      if (!/^\^?[A-Z_]{1,6}$/.test(sym)) return sendJson(res, 400, { error: 'Invalid symbol' });
      if (url.pathname === '/api/chain') return sendJson(res, 200, await getCachedChain(sym));
      if (url.pathname === '/api/gamma') return sendJson(res, 200, await getGamma(sym));
      if (url.pathname === '/api/quant') {
        const date = url.searchParams.get('date') || '';
        if (!/^[A-Z]{1,6}$/.test(sym) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'Needs symbol and date=YYYY-MM-DD' });
        return sendJson(res, 200, await getQuant(sym, date));
      }
      if (url.pathname === '/api/candles') {
        const tf = url.searchParams.get('tf') || '5m';
        return sendJson(res, 200, await cached(`candles:${sym}:${tf}`, 60_000, () => getCandles(sym, tf)));
      }
      return sendJson(res, 404, { error: 'Unknown endpoint' });
    }
    const file = path.normalize(path.join(PUBLIC, decodeURIComponent(url.pathname === '/' ? 'index.html' : url.pathname)));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  } catch (e) {
    if (res.headersSent) return res.end();
    sendJson(res, e instanceof URIError ? 400 : 502, { error: e.message });
  }
}
const server = http.createServer(handle);

// Quant Levels expected-move zone (open ± the 0DTE straddle priced at the previous close).
const getQuant = makeQuant({ dir: DATA_DIR, getGamma });
// Compares Quant Levels built at the previous close, pre-market and at the open (scored after each close).
const quantCompare = process.env.ARCHIVE === 'off' ? null : startQuantCompare({ dir: DATA_DIR, getChain: getCachedChain, getQuant });

// SPX flow: P/C divergence, AG/NG shifts and power strike, scored on what price did next.
const flow = startFlow({ dir: DATA_DIR, getChain: getCachedChain, record: process.env.FLOW !== 'off' });

if (LOCAL_ONLY) http.createServer(handle).on('error', () => { /* no IPv6 here */ }).listen({ port: PORT, host: '::1' }); // "localhost" can mean either address
server.listen({ port: PORT, host: HOST === 'localhost' || HOST === '::1' ? '127.0.0.1' : HOST }, () => {
  console.log(`GammaDesk running at http://localhost:${PORT}${PASSWORD ? ' (password protected)' : LOCAL_ONLY ? ' (this computer only; set APP_PASSWORD to allow other devices)' : ' (OPEN to other devices without a password)'}`);
  const st = schwab.status();
  console.log(`Options data: ${useSchwab() ? `Schwab real-time (sign-in valid ${st.hoursLeft.toFixed(0)} more hours)` : st.configured ? 'CBOE delayed; Schwab configured but not signed in (use the Data button in the app)' : 'CBOE delayed (Schwab not configured)'}.`);
});

// Archive: saves real chains (every 30 min), gamma profiles (every 15 min) and intraday bars every trading day for a future real-gamma backtest.
const cachedCandles = (s, tf) => cached(`candles:${s}:${tf}`, 60_000, () => getCandles(s, tf));
const archive = process.env.ARCHIVE === 'off' ? null : startArchive({ dir: DATA_DIR, getChain: getCachedChain, getCandles: cachedCandles, getGamma });

// Confluence ranker: compares the move each signal combination expected with what SPY did.
// Logging live signals needs the paper trader's market context, so it starts with the trader below.
const getHistory = async (s, minutes = 15) => { if (!useSchwab()) throw new Error('Schwab not connected'); return cached(`history:${s}:${minutes}`, 60 * 60_000, () => schwab.bars(s, { minutes })); };
let ranker = startRanker({ dir: DATA_DIR, getCandles: cachedCandles, getHistory });
const bounce = startBounce({ getCandles: cachedCandles, getHistory, getFlowDays: flow.days, getLog: () => ranker.log() });
let review = null; // daily session review, needs the paper account
let learner = null; // post-session learning, needs the paper trader

// Paper trader: runs the bot on a fake $10,000 account while this server is running.
let trader = null;
function startTrader() {
  import('./trader.mjs')
    .then((m) => {
      trader = m.start({
        getChain: getCachedChain,
        getCandles: cachedCandles,
        getGamma,
        getFlow: flow.status,
        getQuant,
        dir: DATA_DIR,
      });
      ranker = startRanker({ dir: DATA_DIR, getCandles: cachedCandles, getHistory, getContext: trader.context });
      review = startReview({ dir: DATA_DIR, getCandles: cachedCandles, getAccount: () => { const s = trader.snapshot(); return { state: s.state, cfg: s.cfg }; }, getLog: ranker.log });
      learner = startLearner({ dir: DATA_DIR, getCandles: cachedCandles, trader: m });
      console.log(`Paper trader running (state in ${path.join(DATA_DIR, 'paper-account.json')}). Keep this running during market hours.`);
    })
    .catch((e) => {
      console.error('Paper trader failed to start:', e.message);
      if (!trader) setTimeout(startTrader, 60e3); // e.g. the account file was locked for a moment
    });
}
if (process.env.PAPER !== 'off') startTrader();
