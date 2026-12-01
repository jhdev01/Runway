/**
 * Runway's own log file (userData/runway.log): everything the main process
 * prints, plus crashes and hangs, with local timestamps. Kept small (one
 * 3 MB backup). Lets the operator send what happened when Runway froze or
 * closed, without DevTools open at the time.
 */
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as util from 'util';

let logPath = '';
let installed = false;

const stamp = (): string => {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

export function diagLogPath(): string { return logPath; }

/** What the main process is busy with (shown in the log if it stalls). */
let busyWith = '';
export function busy<T>(label: string, fn: () => T): T {
  const prev = busyWith; busyWith = label;
  const t = Date.now();
  try { return fn(); } finally {
    busyWith = prev;
    const ms = Date.now() - t;
    if (ms > 300) diag('slow', `${label} took ${ms} ms`);
  }
}

// Lines are buffered and written in the background (twice a second), so
// logging never makes the main process wait on the disk.
let buf: string[] = [];
let flushing = false;
async function flush(): Promise<void> {
  if (flushing || buf.length === 0 || !logPath) return;
  flushing = true;
  const lines = buf.join('');
  buf = [];
  try {
    try { if ((await fs.promises.stat(logPath)).size > 3 * 1024 * 1024) await fs.promises.rename(logPath, logPath + '.1'); } catch { /* none yet */ }
    await fs.promises.appendFile(logPath, lines);
  } catch { /* disk full etc. */ }
  flushing = false;
}
export function diag(level: string, ...args: unknown[]): void {
  if (!logPath) return;
  try {
    const text = args.map(a => (typeof a === 'string' ? a : util.inspect(a, { depth: 4, breakLength: 200 }))).join(' ');
    buf.push(`${stamp()} [${level}] ${text.slice(0, 4000)}\n`);
    if (buf.length > 2000) buf.splice(0, buf.length - 2000);
    // Crashes and exits are written straight away (the process may be going).
    if (level === 'CRASH' || level === 'exit') { fs.appendFileSync(logPath, buf.join('')); buf = []; }
  } catch { /* logging only */ }
}

/** Mirror console output into the log file and record crashes. Call once, early. */
export function installDiagLog(): void {
  if (installed) return;
  installed = true;
  try { logPath = path.join(app.getPath('userData'), 'runway.log'); } catch { return; }
  for (const level of ['log', 'warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => { orig(...args); diag(level, ...args); };
  }
  setInterval(() => { void flush(); }, 500).unref();
  diag('start', `Runway ${app.getVersion()} on ${process.platform} ${process.arch}, Electron ${process.versions.electron}`);
  app.on('render-process-gone', (_e, _wc, details) => diag('CRASH', 'window process gone', details));
  app.on('child-process-gone', (_e, details) => diag('CRASH', 'helper process gone', details));
  process.on('exit', code => diag('exit', `code ${code}`));
  // Stall watch: if the main process doesn't get back to its timer for a
  // second or more, everything in Runway waits; say so, and on what.
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const lag = now - last - 250;
    if (lag > 1000) diag('STALL', `main process blocked ~${Math.round(lag / 100) / 10} s${busyWith ? ` (busy: ${busyWith})` : ''}`);
    last = now;
  }, 250).unref();
}
