// SPX flow recorder: every 3 minutes of the regular session, saves one snapshot of the nearest SPX expiration
// (cumulative call/put volume, net GEX, AG, NG, walls, flip, power strike) to DATA_DIR/flow/YYYY-MM-DD.jsonl,
// and scores the signals in public/js/flow.js from what price did after each one was confirmed.
// Needs real-time data: on 15-minute-delayed quotes it records nothing.
import fs from 'node:fs';
import path from 'node:path';
import { buildMarket } from './public/js/data.js';
import { computeLevels, groupExps } from './public/js/levels.js';
import { closeMin } from './public/js/math.js';
import { flowSnapshot, analyzeFlow } from './public/js/flow.js';

const EVERY = 3 * 60e3;
const fmtET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false });
function et(ms = Date.now()) {
  const p = Object.fromEntries(fmtET.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: (+p.hour % 24) * 60 + +p.minute, dow: p.weekday };
}

export function startFlow({ dir, getChain, record = true }) {
  const root = path.join(dir, 'flow');
  const days = new Map(); // date -> snapshots
  const parse = (l) => { try { return l.trim() ? [JSON.parse(l)] : []; } catch { return []; } };
  try {
    for (const f of fs.readdirSync(root).filter((x) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(x)).sort()) {
      days.set(f.slice(0, 10), fs.readFileSync(path.join(root, f), 'utf8').split('\n').flatMap(parse));
    }
  } catch { /* nothing recorded yet */ }
  let busy = false, lastTry = 0, msg = 'Waiting for the next regular session.', result = null;

  function analyze() {
    const list = [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, snaps]) => ({ date, snaps }));
    result = analyzeFlow(list, (t) => et(t).hm);
  }

  async function tick() {
    const t = et();
    if (busy || ['Sat', 'Sun'].includes(t.dow) || t.hm < 570 || t.hm > closeMin(t.date) || Date.now() - lastTry < EVERY - 5e3) return;
    busy = true;
    lastTry = Date.now();
    try {
      const raw = await getChain('SPX');
      if (raw.delayed !== false) { msg = 'Paused: SPX data is delayed. Sign in to Schwab with the Data button.'; return; }
      if (!String(raw.quote?.last_trade_time || '').startsWith(t.date)) { msg = 'No SPX trades yet today.'; return; }
      const mkt = buildMarket(raw), ex = groupExps(mkt, 'daily', []);
      if (!ex.length) return;
      const lv = computeLevels(mkt, ex);
      if (!lv.total) { msg = 'Waiting: the SPX feed has no open interest right now.'; return; }
      const snap = { ...flowSnapshot(mkt, lv, Date.now()), exp: ex[0] };
      fs.mkdirSync(root, { recursive: true });
      fs.appendFileSync(path.join(root, `${t.date}.jsonl`), `${JSON.stringify(snap)}\n`);
      if (!days.has(t.date)) days.set(t.date, []);
      days.get(t.date).push(snap);
      msg = 'Recording every 3 minutes.';
      analyze();
    } catch (e) { msg = `Last snapshot failed: ${e.message}`; console.error(`[flow] ${msg}`); } finally { busy = false; }
  }

  function status() {
    const { date, hm } = et(), today = days.get(date) || [];
    const last = today.at(-1) || null, recent = result.days.at(-1) || null;
    return {
      live: Boolean(last) && hm >= 570 && hm <= closeMin(date) && Date.now() - last.t < 10 * 60e3,
      open: today[0] && et(today[0].t).hm <= 585 ? today[0] : null, // only if recording began by 9:45
      last, msg, sessions: days.size, snapshots: [...days.values()].reduce((a, d) => a + d.length, 0),
      events: result.days.find((d) => d.date === date)?.events || [],
      recent: recent ? { date: recent.date, events: recent.events.slice(-12) } : null, stats: result.stats,
    };
  }

  analyze();
  if (record) { setInterval(tick, 20e3); tick(); }
  return { status, tick, days: () => [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, snaps]) => ({ date, snaps })) };
}
