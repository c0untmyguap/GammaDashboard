// Keeps the GammaDesk server running: starts it when nothing answers on the port, and restarts it if it stops or hangs.
// If you started the server yourself, this only watches, and takes over once that one stops.
//
//   node keep-alive.mjs            run it (the Startup shortcut does this when you sign in to Windows)
//   node keep-alive.mjs restart    restart the server it runs, e.g. after a code change
//   node keep-alive.mjs stop       stop the server it runs, and this
//
// Log: DATA_DIR/server.log
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const fromEnvFile = (k) => { try { return new RegExp(`^\\s*${k}\\s*=\\s*["']?([^"'\\r\\n#]+)`, 'm').exec(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'))?.[1].trim(); } catch { return undefined; } };
const PORT = +(process.env.PORT || fromEnvFile('PORT') || 5173), CONTROL = PORT + 1000;
const DATA = process.env.DATA_DIR || fromEnvFile('DATA_DIR') || path.join(ROOT, 'data'), LOG = path.join(DATA, 'server.log');
const EVERY = 15e3, HUNG_AFTER = 8; // 2 minutes of no answer from our own server

const cmd = process.argv[2];
if (cmd) {
  if (!['restart', 'stop'].includes(cmd)) { console.error('Use: node keep-alive.mjs [restart | stop]'); process.exit(1); }
  net.connect(CONTROL, '127.0.0.1', function () { this.end(cmd); })
    .on('data', (d) => console.log(String(d))).on('error', () => { console.error('keep-alive is not running.'); process.exitCode = 1; });
} else run();

function run() {
  fs.mkdirSync(DATA, { recursive: true });
  const log = (m) => { const l = `[${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} ET] ${m}`; console.log(l); try { fs.appendFileSync(LOG, `${l}\n`); } catch { /* logging must never stop the watch */ } };
  let child = null, startedAt = 0, misses = 0, fails = 0, waitUntil = 0, watching = false, stopping = false;

  function start() {
    try { if (fs.statSync(LOG).size > 5e6) fs.renameSync(LOG, `${LOG}.old`); } catch { /* no log yet */ }
    startedAt = Date.now(); misses = 0;
    const c = child = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    log(`Server started (process ${c.pid}).`);
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { process.stdout.write(d); try { fs.appendFileSync(LOG, d); } catch { /* as above */ } });
    c.on('error', (e) => log(`Could not start the server: ${e.message}`));
    c.on('close', (code) => {
      if (child === c) child = null;
      if (stopping) { log('Stopped on request.'); process.exit(0); }
      fails = Date.now() - startedAt > 10 * 60e3 ? 0 : fails + 1;
      const wait = Math.min(300, 5 * 2 ** Math.max(0, fails - 1)); // 5s, 10s, 20s ... 5 minutes
      waitUntil = Date.now() + wait * 1e3;
      log(`Server stopped (code ${code}). Restarting in ${wait}s.`);
      setTimeout(check, wait * 1e3 + 100);
    });
  }
  let checking = false;
  async function check() {
    if (checking || stopping) return;
    checking = true;
    try {
      const up = await fetch(`http://localhost:${PORT}/healthz`, { signal: AbortSignal.timeout(10e3) }).then((r) => r.ok, () => false);
      if (up) { misses = 0; if (!child && !watching) { watching = true; log('A server is already running. Watching it.'); } return; }
      if (child) { if (++misses >= HUNG_AFTER) { log('Server is not answering. Restarting it.'); misses = 0; child.kill(); } return; }
      watching = false;
      if (Date.now() >= waitUntil) start();
    } finally { checking = false; }
  }
  // Also the lock that keeps a second copy from running.
  net.createServer((s) => {
    s.on('error', () => {});
    s.on('data', (d) => {
      const c = String(d).trim();
      if (c === 'restart') { if (child) { s.end('Restarting the server.'); fails = 0; child.kill(); } else s.end('The running server was started by hand: stop it there and keep-alive will start a new one.'); }
      else if (c === 'stop') { s.end('Stopping.'); stopping = true; if (child) child.kill(); else setTimeout(() => process.exit(0), 200); }
    });
  }).on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? 'keep-alive is already running.' : e.message); process.exit(1); })
    .listen(CONTROL, '127.0.0.1', () => { log(`keep-alive watching port ${PORT}.`); check(); setInterval(check, EVERY); });
}
