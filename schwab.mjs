// Schwab Trader API client (market data only): OAuth sign-in, token refresh, and option chains
// converted into the same compact format the CBOE loader produces.
//
// Setup: create an app at developer.schwab.com with the "Market Data" product, then put
// SCHWAB_APP_KEY, SCHWAB_APP_SECRET and SCHWAB_CALLBACK (exactly as registered) in .env.
// Sign-in: open the authorize URL, log in, copy the address you're redirected to (it fails to
// load on https://127.0.0.1, which is expected) and paste it into the app's Data panel.
// Schwab access tokens last 30 minutes (refreshed automatically); the sign-in itself lasts 7 days.
import fs from 'node:fs';
import path from 'node:path';
import { writeJson } from './safefile.mjs';

const API = 'https://api.schwabapi.com';
const REFRESH_LIFETIME_MS = 7 * 864e5;
const INDEX = { SPX: '$SPX', NDX: '$NDX', RUT: '$RUT', VIX: '$VIX' }; // Schwab's index symbols

const etParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
const etIso = (ms) => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day}T${String(+p.hour % 24).padStart(2, '0')}:${p.minute}:${p.second}`; };
const utcStamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const ymd = (ms) => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day}`; };

export function createSchwab({ dir, appKey, appSecret, callback = 'https://127.0.0.1' }) {
  const file = path.join(dir, 'schwab-tokens.json');
  let tokens = null;
  let lastError = null, lastOk = null;
  try { tokens = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { tokens = null; }
  const save = () => { fs.mkdirSync(dir, { recursive: true }); writeJson(file, tokens, { mode: 0o600 }); };
  const configured = () => Boolean(appKey && appSecret);
  const refreshExpiresAt = () => (tokens ? tokens.refresh_issued_at + REFRESH_LIFETIME_MS : 0);
  const connected = () => configured() && Boolean(tokens?.refresh_token) && Date.now() < refreshExpiresAt();

  async function tokenRequest(body) {
    const r = await fetch(`${API}/v1/oauth/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${appKey}:${appSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(20e3),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Schwab sign-in failed (${r.status}): ${j.error_description || j.error || 'unknown error'}`);
    return j;
  }

  // Accepts the full redirected URL (or just the code) and exchanges it for tokens.
  async function connect(pasted) {
    if (!configured()) throw new Error('Add SCHWAB_APP_KEY and SCHWAB_APP_SECRET to .env and restart the server first.');
    const raw = String(pasted || '').trim();
    let code = raw;
    if (/[?&]|:\/\//.test(raw)) { // a URL or query string: pull out ?code=
      try { code = new URL(raw.includes('://') ? raw : `https://x/?${raw.split('?').pop()}`).searchParams.get('code'); } catch { code = null; }
    }
    if (!code) throw new Error('No authorization code found. Paste the full address of the page Schwab redirected you to (it contains "?code=").');
    const j = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: callback });
    tokens = { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + (j.expires_in || 1800) * 1000, refresh_issued_at: Date.now() };
    save();
    lastError = null;
    return status();
  }

  function disconnect() {
    tokens = null;
    try { fs.unlinkSync(file); } catch { /* already gone */ }
    return status();
  }

  let refreshing = null; // callers that need a new access token at once share one refresh
  async function accessToken() {
    if (!connected()) throw new Error(tokens ? 'Schwab sign-in expired (7-day limit). Sign in again from the Data panel.' : 'Schwab is not connected.');
    if (Date.now() < tokens.expires_at - 60e3) return tokens.access_token;
    refreshing ||= (async () => {
      const used = tokens.refresh_token, j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: used });
      if (tokens?.refresh_token !== used) return; // signed in again or disconnected meanwhile
      tokens = { ...tokens, access_token: j.access_token, refresh_token: j.refresh_token || used, expires_at: Date.now() + (j.expires_in || 1800) * 1000 };
      try { save(); } catch (e) { console.error(`Could not save the Schwab sign-in: ${e.message}`); }
    })().finally(() => { refreshing = null; });
    await refreshing;
    if (!tokens) throw new Error('Schwab is not connected.');
    return tokens.access_token;
  }

  // Schwab answers bursts with 429 (too many requests) even well under its per-minute limit, so requests go out
  // at most PACE.slots at a time and PACE.gapMs apart, and a 429 is retried after a pause before anyone falls back.
  const PACE = { slots: 2, gapMs: 250, waits: [2e3, 5e3, 12e3] };
  let busy = 0, nextAt = 0;
  const queue = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  function pump() {
    while (busy < PACE.slots && queue.length) {
      busy++;
      const start = queue.shift(), at = Math.max(Date.now(), nextAt);
      nextAt = at + PACE.gapMs;
      setTimeout(start, Math.max(0, at - Date.now()));
    }
  }
  function paced(fn) {
    return new Promise((resolve, reject) => {
      queue.push(() => fn().then(resolve, reject).finally(() => { busy--; pump(); }));
      pump();
    });
  }

  async function get(p, params) {
    const url = `${API}${p}?${new URLSearchParams(params)}`;
    let r;
    for (let i = 0; ; i++) {
      const token = await accessToken();
      r = await paced(() => fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(45e3) }));
      if (r.status !== 429 || i >= PACE.waits.length) break;
      await r.body?.cancel().catch(() => {});
      const after = Number(r.headers.get('retry-after'));
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1e3, 30e3) : PACE.waits[i]);
    }
    if (r.status === 401 && tokens) { tokens.expires_at = 0; } // force a refresh next time
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`Schwab ${p} returned ${r.status}${t ? `: ${t.slice(0, 160)}` : ''}`);
    }
    return r.json();
  }

  // Schwab rejects very large responses (a full SPX chain returns 502 TooBigBody), so a range that is too
  // big is split in half until it fits. The ranges that worked are remembered per symbol for the next call.
  const plans = new Map(); // "SPX|180" -> [[fromDay, toDay], ...]
  async function chainParts(params, now, from, to) {
    try {
      const d = await get('/marketdata/v1/chains', { ...params, fromDate: ymd(now + from * 864e5), toDate: ymd(now + to * 864e5) });
      return [{ from, to, d }];
    } catch (e) {
      if (!/TooBigBody|buffer overflow/i.test(e.message) || to <= from) throw e;
      const m = Math.floor((from + to) / 2);
      return [...await chainParts(params, now, from, m), ...await chainParts(params, now, m + 1, to)];
    }
  }

  // Option chain in the CBOE-compatible compact format used by the app.
  async function chain(sym, { days = 180 } = {}) {
    try {
      const now = Date.now();
      const params = { symbol: INDEX[sym] || sym, contractType: 'ALL', strategy: 'SINGLE', range: 'ALL', includeUnderlyingQuote: 'true' };
      const key = `${sym}|${days}`;
      await accessToken(); // refresh once before the parallel requests
      const parts = (await Promise.all((plans.get(key) || (sym === 'SPX' && days === 180 ? [[0, 22], [23, 45], [46, 90], [91, 180]] : [[0, days]])).map(([a, b]) => chainParts(params, now, a, b)))).flat();
      plans.set(key, parts.map((p) => [p.from, p.to]));
      // a date range with no expirations can come back as a non-success status; that's only an error if nothing succeeded
      const good = parts.map((p) => p.d).filter((x) => !x.status || x.status === 'SUCCESS');
      if (!good.length) throw new Error(`Schwab chain status ${parts[0].d.status}`);
      const d = { ...good[0], isDelayed: good.some((x) => x.isDelayed), callExpDateMap: Object.assign({}, ...good.map((x) => x.callExpDateMap)), putExpDateMap: Object.assign({}, ...good.map((x) => x.putExpDateMap)) };
      const out = toCompact(sym, d, now);
      lastOk = Date.now(); lastError = null;
      return out;
    } catch (e) {
      lastError = e.message;
      throw e;
    }
  }

  // Regular-session bars, oldest first, in the app's candle format (15-minute bars go back about 9 months). On early-close
  // days Schwab pads the afternoon with after-hours prints, so a nearly empty afternoon is cut at 13:00.
  async function bars(sym, { minutes = 15, days = 270 } = {}) {
    const d = await get('/marketdata/v1/pricehistory', { symbol: INDEX[sym] || sym, periodType: 'day', frequencyType: 'minute', frequency: minutes, startDate: Date.now() - days * 864e5, endDate: Date.now(), needExtendedHoursData: 'false' });
    const by = new Map();
    for (const c of d.candles || []) {
      const p = etParts(c.datetime), hm = (+p.hour % 24) * 60 + +p.minute, k = `${p.year}-${p.month}-${p.day}`;
      if (hm < 570 || hm >= 960) continue;
      if (!by.has(k)) by.set(k, []);
      by.get(k).push({ hm, time: c.datetime / 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume });
    }
    const vol = (l, f) => l.filter(f).reduce((a, c) => a + c.volume, 0);
    const candles = [...by.values()].flatMap((l) => {
      const am = vol(l, (c) => c.hm < 690), pm = vol(l, (c) => c.hm >= 840), early = am > 0 && l.at(-1).hm >= 930 && pm < 0.15 * am;
      return l.filter((c) => !early || c.hm < 780).map(({ hm, ...c }) => c);
    });
    if (!candles.length) throw new Error(`No Schwab bars for ${sym}`);
    return { symbol: sym, tf: `${minutes}m`, gmtoffset: -18000, candles };
  }

  function status() {
    const exp = refreshExpiresAt();
    return {
      configured: configured(), connected: connected(), callback,
      signedInAt: tokens?.refresh_issued_at ?? null, expiresAt: tokens ? exp : null,
      hoursLeft: tokens ? Math.max(0, (exp - Date.now()) / 36e5) : null,
      lastOk, lastError,
    };
  }

  const authUrl = () => `${API}/v1/oauth/authorize?response_type=code&client_id=${encodeURIComponent(appKey || '')}&redirect_uri=${encodeURIComponent(callback)}`;

  // Latest trade of one symbol (e.g. '/ES', which trades nearly 24 hours): { last, time } or null.
  async function quote(sym) {
    const d = await get('/marketdata/v1/quotes', { symbols: sym, fields: 'quote' });
    const q = (d?.[sym] ?? Object.values(d || {})[0])?.quote; // '/ES' comes back keyed by the front contract, e.g. '/ESZ26'
    return q?.lastPrice > 0 ? { last: q.lastPrice, time: q.tradeTime || q.quoteTime || null } : null;
  }

  return { configured, connected, connect, disconnect, chain, bars, quote, status, authUrl };
}

// Schwab chain JSON -> { symbol, timestamp, quote, expirations, contracts, source, delayed }
export function toCompact(sym, d, now = Date.now()) {
  const u = d.underlying || {};
  const spot = u.last || u.mark || d.underlyingPrice;
  const expIndex = new Map(), expirations = [], contracts = [];
  for (const [map, type] of [[d.callExpDateMap, 'C'], [d.putExpDateMap, 'P']]) {
    for (const [expKey, strikes] of Object.entries(map || {})) {
      const e = expKey.split(':')[0];
      for (const list of Object.values(strikes)) {
        for (const o of list) {
          if (o.isNonStandard || o.isMini) continue; // adjusted / mini contracts don't share the 100x deliverable
          if (!expIndex.has(e)) { expIndex.set(e, expirations.length); expirations.push(e); }
          const iv = o.volatility > 0 && o.volatility < 900 ? o.volatility / 100 : 0;
          const ok = (v) => (Number.isFinite(v) && v > -900 ? v : 0);
          // [expIdx, type, strike, bid, ask, last, iv, oi, volume, delta, gamma]
          contracts.push([expIndex.get(e), type, o.strikePrice, ok(o.bid), ok(o.ask), ok(o.last), iv, ok(o.openInterest), ok(o.totalVolume), ok(o.delta), ok(o.gamma)]);
        }
      }
    }
  }
  const quoteMs = u.quoteTime || u.tradeTime || now;
  return {
    symbol: sym, source: 'schwab', delayed: Boolean(d.isDelayed),
    timestamp: utcStamp(quoteMs),
    quote: {
      symbol: sym, current_price: spot, close: spot, prev_day_close: u.close ?? (spot - (u.change || 0)),
      price_change: u.change ?? 0, price_change_percent: u.percentChange ?? 0, iv30: d.volatility > 0 && d.volatility < 900 ? d.volatility : null,
      last_trade_time: etIso(u.tradeTime || quoteMs),
    },
    expirations, contracts,
  };
}
