// Crash-safe JSON files for things that must not be lost (paper account, bot memory, Schwab sign-in).
// Writes go to a temporary file that then replaces the real one, so a crash or power cut never leaves half a file.
// With backup, the last good copy is also kept as <name>.backup.json, refreshed at most once an hour.
import fs from 'node:fs';

const backupOf = (file) => file.replace(/\.json$/, '.backup.json');
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function writeJson(file, obj, { backup = false, mode } = {}) {
  const text = JSON.stringify(obj), tmp = `${file}.tmp`;
  if (text === undefined) throw new Error(`Nothing to save to ${file}`);
  if (backup) {
    let age = Infinity;
    try { age = Date.now() - fs.statSync(backupOf(file)).mtimeMs; } catch { /* no backup yet */ }
    if (age > 36e5) { try { replace(`${backupOf(file)}.tmp`, backupOf(file), text, mode); } catch { /* the main save below matters more */ } }
  }
  replace(tmp, file, text, mode);
}

function replace(tmp, file, text, mode) {
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  for (let i = 0; ; i++) { // OneDrive or antivirus can hold the file for a moment
    try { return fs.renameSync(tmp, file); } catch (e) { if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e; pause(60); }
  }
}

// Returns the saved object, or null if it never existed. A damaged or vanished file is restored from its backup. If it is
// damaged and there is no usable backup, or it can't be read right now, this throws: never mistake that for "no file".
export function readJson(file, { backup = false, log = console.error } = {}) {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const parse = (s) => { try { return JSON.parse(s) ?? null; } catch { return null; } };
  const text = read(file), val = text == null ? null : parse(text);
  if (val) return val;
  if (text != null) fs.writeFileSync(file.replace(/\.json$/, `.damaged-${Date.now()}.json`), text); // keep the evidence
  const old = backup ? read(backupOf(file)) : null, saved = old == null ? null : parse(old);
  if (saved) { log(`${file} was ${text == null ? 'missing' : 'damaged'}; restored the last backup.`); return saved; }
  if (text != null) throw new Error(`${file} is damaged and has no usable backup. Restore it (OneDrive keeps version history) or delete it to start over.`);
  return null;
}
