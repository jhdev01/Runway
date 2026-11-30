// Spotify waveforms (macOS 13+).
//
// While switched on, Runway listens to the Spotify app's audio output with
// a small helper (native/spotify-levels) that reports only loudness, never
// the sound. Each reading is placed on the song's timeline using Spotify's
// playhead, so any song that plays through (a test run, a service, an
// audition, or a scan) gets a waveform picture for the song editor.
//
// Read-only with respect to playback: nothing here starts, stops, seeks or
// changes the volume of Spotify. Waveforms are saved under userData, one
// small file per song.

import { app, utilityProcess, type UtilityProcess } from 'electron';
import { busy, diag } from './diagLog';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { osa, num } from './spotifyTimingTest';
import type { KeyName, SpotifyKeyGuess, SpotifyKeyMiss, SpotifyWaveform, SpotifyWaveformStatus } from '../shared/types';
import type { BeatInfo } from '../shared/beats';
import { mainBpm, TEMPO_ALGO, type TempoHint, type TempoMap } from '../shared/tempo';
import { runFinish, tempoFromOnsets as tempoInline, type FinishJob, type FinishResult, type TempoJob } from './analysisWorker';

const BIN_SEC = 0.1;            // one waveform column per 0.1 s of song
const POLL_MS = 400;            // how often Spotify's playhead is read
const ANCHOR_MAX_AGE_MS = 1500; // readings older than this can't place audio
const AFTER_JUMP_MS = 700;      // ignore audio right after a jump
const MIN_VOLUME = 5;           // below this Spotify is too quiet to measure
const IDLE_STOP_MS = 20_000;    // stop listening after Spotify is idle this long
const SAVE_DEBOUNCE_MS = 3000;

interface Anchor { uri: string; posSec: number; at: number; volume: number; playing: boolean; durSec: number }
/**
 * Everything heard of a song's beat so far, across every time it played:
 * the onset curve (see beats.ts) at song time, with which frames were heard.
 * The tempo is worked out from all of it, so a later listen to one part of
 * the song adds to what's known instead of replacing it.
 */
interface Onsets { hopSec: number; lead: number; flux: Float32Array; low: Float32Array; heard: Uint8Array }
interface Wave { durationSec: number; peaks: number[]; key?: SpotifyKeyGuess; keyMiss?: SpotifyKeyMiss; beats?: BeatInfo; tempo?: TempoMap; onsets?: Onsets; hint?: TempoHint } // peaks: 0…1, -1 = not heard yet

// ── Key detection ─────────────────────────────────────────────────────
// While a song plays, its sound (low-rate mono from the helper) is kept in
// memory, one-second slots by song position. When the song stops or
// changes, Runway's own key detector (the one Library uses on your files)
// runs on what was heard, the result is saved with the waveform, and the
// sound is thrown away. Nothing audible is ever written to disk.
const KEY_MIN_SEC = 15;        // need at least this much heard to guess
const END_KEY_SEC = 30;        // the song's ending, for "ends in" keys
interface Slot { data: Float32Array; filled: number }
/**
 * One unbroken stretch of captured sound. Spotify's playhead reading wobbles
 * by up to ~0.15 s, so each buffer isn't placed by it on its own (that
 * smeared the beats); buffers that follow on in time are kept back to back,
 * and the stretch is placed by the average of all the readings.
 */
interface Run { startIdx: number; startWall: number; chunks: Array<{ data: Float32Array; wall: number }>; nextWall: number; errSum: number; errN: number }
let keyBuf: { uri: string; rate: number; durSec: number; runs: Run[]; slots: Map<number, Slot> } | null = null;

let enabled = false;
let tap: ChildProcessWithoutNullStreams | null = null;
let tapState: SpotifyWaveformStatus['tap'] = 'off';
let tapReason: string | undefined;
let pollTimer: NodeJS.Timeout | null = null;
let polling = false;
let anchor: Anchor | null = null;
let prevVolume: number | null = null;
let jumpedAt = 0;
let idleSince: number | null = null;
let retryAfter = 0;
const waves = new Map<string, Wave>();
// Songs with no saved waveform yet, so a live progress view doesn't re-read the disk.
const missing = new Set<string>();
const dirty = new Set<string>();
let saveTimer: NodeJS.Timeout | null = null;
let buf = '';

const dir = () => path.join(app.getPath('userData'), 'spotify-waveforms');
const idOf = (uri: string) => (uri.match(/^spotify:track:([A-Za-z0-9]+)$/) ?? [])[1] ?? null;

function helperPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'runway-spotify-levels')
    : path.join(app.getAppPath(), 'build', 'native', 'runway-spotify-levels');
}

interface SavedOnsets { hopSec: number; lead: number; flux: string; low: string; heard: string }
const b64 = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
function onsetsTo(o: Onsets | undefined): SavedOnsets | undefined {
  return o ? { hopSec: o.hopSec, lead: o.lead, flux: b64(o.flux), low: b64(o.low), heard: b64(o.heard) } : undefined;
}
function onsetsFrom(r: unknown): Onsets | undefined {
  try {
    const o = r as SavedOnsets | undefined;
    if (!o || !(o.hopSec > 0) || typeof o.flux !== 'string') return undefined;
    const f32 = (s: string) => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
    const flux = f32(o.flux), low = f32(o.low);
    const hb = Buffer.from(o.heard, 'base64');
    const heard = new Uint8Array(hb.buffer.slice(hb.byteOffset, hb.byteOffset + hb.byteLength));
    if (flux.length !== low.length || flux.length !== heard.length) return undefined;
    return { hopSec: o.hopSec, lead: o.lead ?? 0, flux, low, heard };
  } catch { return undefined; }
}

// ── Analysis in a helper process ───────────────────────────────────────
// The beat curve, tempo and key of what was heard take seconds on a long
// song; run here they froze Runway. They run in a helper process instead
// (analysisWorker.ts), one job at a time; inline only if it can't start.
let worker: UtilityProcess | null = null;
let workerFailed = false;
let jobId = 1;
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
function getWorker(): UtilityProcess | null {
  if (worker || workerFailed) return worker;
  try {
    const w = utilityProcess.fork(path.join(__dirname, 'analysisWorker.js'), [], { serviceName: 'Runway analysis' });
    w.on('message', (m: { id: number; ok: boolean; out?: unknown; error?: string }) => {
      const p = waiting.get(m.id);
      if (!p) return;
      waiting.delete(m.id);
      if (m.ok) p.resolve(m.out); else p.reject(new Error(m.error ?? 'analysis failed'));
    });
    w.on('exit', (code: number) => {
      diag('warn', `analysis helper exited (code ${code})`);
      worker = null;
      for (const p of waiting.values()) p.reject(new Error('analysis helper stopped'));
      waiting.clear();
    });
    worker = w;
    diag('info', 'analysis helper started');
  } catch (e) {
    console.warn('[spotify-key] analysis helper unavailable, running inline', e);
    workerFailed = true;
  }
  return worker;
}
let jobChain: Promise<unknown> = Promise.resolve();
/** Bumped when a song's drawing is cleared, so analysis started before is dropped. */
const clearGen = new Map<string, number>();
/** Runs one analysis job (in order, one at a time). */
function runJob<T>(job: FinishJob | TempoJob): Promise<T> {
  const run = jobChain.then(() => new Promise<T>((resolve, reject) => {
    const w = getWorker();
    if (!w) {
      try { resolve(busy(`analysis (${job.kind}, inline)`, () => (job.kind === 'finish' ? runFinish(job) : tempoInline(job.onsets, job.hint))) as T); } catch (e) { reject(e as Error); }
      return;
    }
    const id = jobId++;
    waiting.set(id, { resolve: v => resolve(v as T), reject });
    w.postMessage({ id, job });
    setTimeout(() => { if (waiting.delete(id)) reject(new Error('analysis timed out')); }, 120_000);
  }));
  jobChain = run.catch(() => undefined);
  return run;
}
/** Tempo from a song's saved beat curve, in the helper (null if there's too little). */
function tempoFromOnsets(o: Onsets, hint?: TempoHint): Promise<TempoMap | null> {
  return runJob<TempoMap | null>({ kind: 'tempo', onsets: o, hint: hint ?? null }).catch(() => null);
}

function loadWave(uri: string): Wave | null {
  const cached = waves.get(uri);
  if (cached) return cached;
  if (missing.has(uri)) return null;
  const id = idOf(uri);
  if (!id) return null;
  try {
    const raw = busy('reading a waveform', () => JSON.parse(fs.readFileSync(path.join(dir(), `${id}.json`), 'utf8'))) as { durationSec?: number; peaks?: number[]; key?: SpotifyKeyGuess; keyMiss?: SpotifyKeyMiss; beats?: BeatInfo; tempo?: TempoMap; onsets?: SavedOnsets; hint?: TempoHint };
    if (typeof raw.durationSec === 'number' && Array.isArray(raw.peaks)) {
      const w: Wave = { durationSec: raw.durationSec, peaks: raw.peaks.map(v => (v < 0 ? -1 : v / 1000)), key: raw.key, keyMiss: raw.keyMiss, beats: raw.beats,
        // Tempos from an older detector are dropped and measured again.
        tempo: raw.tempo?.v === TEMPO_ALGO ? raw.tempo : undefined,
        onsets: onsetsFrom(raw.onsets),
        hint: raw.hint && raw.hint.bpm > 0 ? raw.hint : undefined };

      waves.set(uri, w);
      return w;
    }
  } catch { /* none yet */ }
  missing.add(uri);
  return null;
}

function saveNow(): void {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (dirty.size === 0) return;
  try { fs.mkdirSync(dir(), { recursive: true }); } catch { /* ignore */ }
  for (const uri of dirty) {
    const w = waves.get(uri);
    const id = idOf(uri);
    if (!w || !id) continue;
    const body = JSON.stringify({ v: 1, binSec: BIN_SEC, durationSec: w.durationSec, key: w.key, keyMiss: w.keyMiss, beats: w.beats, tempo: w.tempo, onsets: onsetsTo(w.onsets), hint: w.hint, peaks: w.peaks.map(v => (v < 0 ? -1 : Math.round(v * 1000))) });
    try { busy('saving a waveform', () => fs.writeFileSync(path.join(dir(), `${id}.json`), body)); } catch { /* disk full etc.: try next time */ }
  }
  dirty.clear();
}

function saveSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, SAVE_DEBOUNCE_MS);
}

/** Share of the song heard; with `edgesSec`, of just its first and last `edgesSec` seconds. */
function coverage(w: Wave | null, edgesSec?: number): number {
  if (!w || w.peaks.length === 0) return 0;
  const n = w.peaks.length;
  const e = edgesSec ? Math.ceil(edgesSec / BIN_SEC) : 0;
  let heard = 0, total = 0;
  for (let i = 0; i < n; i++) {
    if (e && i >= e && i < n - e) continue;
    total++;
    if (w.peaks[i] >= 0) heard++;
  }
  return total ? heard / total : 0;
}

// Sound heard since the last playhead reading is placed where the song
// should be by then. If the next reading shows a jump (a seek, a new song),
// that placement was wrong (it drew loud bits into a quiet ending), so it's
// held back here until a reading confirms it, and undone if one doesn't.
/** Songs being re-scanned: spots already redrawn this time. */
const redraw = new Map<string, Set<number>>();
let pendingLevels: Array<{ uri: string; bin: number; prev: number; wall: number }> = [];
function revertSince(sinceWall: number): void {
  for (let i = pendingLevels.length - 1; i >= 0; i--) {
    const p = pendingLevels[i];
    if (p.wall < sinceWall) break;
    const w = waves.get(p.uri);
    if (w && p.bin < w.peaks.length) { w.peaks[p.bin] = p.prev; dirty.add(p.uri); }
    redraw.get(p.uri)?.delete(p.bin);   // a re-scan draws this spot fresh again
  }
  pendingLevels = pendingLevels.filter(p => p.wall < sinceWall);
  if (keyBuf) {
    for (const r of keyBuf.runs) r.chunks = r.chunks.filter(c => c.wall < sinceWall);
    keyBuf.runs = keyBuf.runs.filter(r => r.chunks.length > 0);
  }
}

/** Places one audio buffer's peak on the song's timeline. */
function onLevel(wallMs: number, durMs: number, peak: number): void {
  const a = anchor;
  if (!a || !a.playing || !idOf(a.uri)) return;
  if (Date.now() - a.at > ANCHOR_MAX_AGE_MS) return;
  if (wallMs - jumpedAt < AFTER_JUMP_MS) return;
  // Only while the volume is steady (Runway's fades move it), and loud
  // enough to measure. Readings are scaled back up to full volume.
  if (a.volume < MIN_VOLUME || prevVolume !== a.volume) return;
  const startSec = a.posSec + (wallMs - a.at) / 1000;
  const endSec = startSec + durMs / 1000;
  if (startSec < 0 || endSec > a.durSec + 0.5) return;
  let w = loadWave(a.uri);
  const bins = Math.max(1, Math.ceil(a.durSec / BIN_SEC));
  if (!w || w.peaks.length !== bins) {
    w = { durationSec: a.durSec, peaks: new Array(bins).fill(-1) };
    waves.set(a.uri, w);
    missing.delete(a.uri);
  }
  const level = Math.min(1, peak / (a.volume / 100));
  const b0 = Math.max(0, Math.floor(startSec / BIN_SEC));
  const b1 = Math.min(bins - 1, Math.floor(endSec / BIN_SEC));
  const fresh = redraw.get(a.uri);
  for (let b = b0; b <= b1; b++) {
    // Re-scan: the first reading of each spot this time replaces the old one.
    if (fresh && !fresh.has(b)) {
      fresh.add(b);
      pendingLevels.push({ uri: a.uri, bin: b, prev: w.peaks[b], wall: wallMs });
      w.peaks[b] = level;
    } else if (level > w.peaks[b]) { pendingLevels.push({ uri: a.uri, bin: b, prev: w.peaks[b], wall: wallMs }); w.peaks[b] = level; }
  }
  if (!keyBuf || keyBuf.uri !== a.uri) {
    // Loudness is arriving but no sound for key listening.
    if (!w.key && (!w.keyMiss || w.keyMiss.why !== 'no-sound')) w.keyMiss = { at: Date.now(), heardSec: 0, why: 'no-sound' };
  } else if (w.keyMiss?.why === 'no-sound') {
    w.keyMiss = undefined;
  }
  dirty.add(a.uri);
  saveSoon();
}

/** Keeps one audio buffer (in memory) at its place in the song, for key detection. */
function onPcm(wallMs: number, rate: number, b64: string): void {
  const a = anchor;
  if (!a || !a.playing || !idOf(a.uri) || !(rate > 1000)) return;
  if (Date.now() - a.at > ANCHOR_MAX_AGE_MS) return;
  if (wallMs - jumpedAt < AFTER_JUMP_MS) return;
  if (a.volume < MIN_VOLUME) return;
  const startSec = a.posSec + (wallMs - a.at) / 1000;
  if (startSec < 0 || startSec > a.durSec) return;
  if (!keyBuf || keyBuf.uri !== a.uri || keyBuf.rate !== rate) {
    if (keyBuf) finishKey();
    keyBuf = { uri: a.uri, rate, durSec: a.durSec, runs: [], slots: new Map() };
  }
  const bytes = Buffer.from(b64, 'base64');
  const n = Math.floor(bytes.length / 2);
  if (n === 0) return;
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = bytes.readInt16LE(i * 2) / 32768 || 1e-9;
  const idx = startSec * rate;
  const run = keyBuf.runs[keyBuf.runs.length - 1];
  // Follows straight on from the last buffer (by the capture clock), and the
  // playhead agrees to within 0.4 s: same stretch.
  // Within a stretch each buffer goes where the capture clock (exact to
  // ~1 ms) puts it after the stretch's first one.
  const steady = run ? run.startIdx + ((wallMs - run.startWall) / 1000) * rate : 0;
  if (run && Math.abs(wallMs - run.nextWall) < 40 && Math.abs(idx - steady) < 0.4 * rate) {
    run.errSum += idx - steady;
    run.errN++;
    run.chunks.push({ data, wall: wallMs });
  } else {
    keyBuf.runs.push({ startIdx: idx, startWall: wallMs, chunks: [{ data, wall: wallMs }], nextWall: 0, errSum: 0, errN: 1 });
  }
  keyBuf.runs[keyBuf.runs.length - 1].nextWall = wallMs + (n / rate) * 1000;
}

/** Writes the captured stretches into one-second slots by song position. */
function placeRuns(kb: NonNullable<typeof keyBuf>): void {
  for (const r of kb.runs) {
    const base = r.startIdx + r.errSum / r.errN;
    for (const { data: c, wall } of r.chunks) {
      let idx = Math.round(base + ((wall - r.startWall) / 1000) * kb.rate);
      for (let i = 0; i < c.length; i++, idx++) {
        if (idx < 0) continue;
        const sec = Math.floor(idx / kb.rate);
        let slot = kb.slots.get(sec);
        if (!slot) { slot = { data: new Float32Array(kb.rate), filled: 0 }; kb.slots.set(sec, slot); }
        const off = idx - sec * kb.rate;
        if (slot.data[off] === 0) slot.filled++;
        slot.data[off] = c[i];
      }
    }
  }
  kb.runs = [];
}

function joinSlots(secs: number[], slots: Map<number, Slot>, rate: number): Float32Array {
  const out = new Float32Array(secs.length * rate);
  secs.forEach((s, i) => out.set(slots.get(s)!.data, i * rate));
  return out;
}

/** Runs the key detector on what was heard of the song, saves the result, drops the audio. */
function finishKey(): void {
  const kb = keyBuf;
  keyBuf = null;
  if (!kb) return;
  redraw.delete(kb.uri);
  placeRuns(kb);
  const full = [...kb.slots.entries()].filter(([, s]) => s.filled >= kb.rate * 0.8).map(([sec]) => sec).sort((x, y) => x - y);
  if (full.length < KEY_MIN_SEC) {
    const w = loadWave(kb.uri);
    if (w && !w.key) {
      w.keyMiss = { at: Date.now(), heardSec: full.length, why: kb.slots.size === 0 ? 'no-sound' : 'too-short' };
      dirty.add(kb.uri);
      saveSoon();
    }
    console.log('[spotify-key]', kb.uri, { skipped: 'too little sound', heardSec: full.length, needSec: KEY_MIN_SEC });
    return;
  }
  // The heavy part runs in the helper; the results are filed when it's done.
  const audio = joinSlots(full, kb.slots, kb.rate);
  kb.slots.clear();
  const uri = kb.uri, durSec = kb.durSec, rate = kb.rate;
  const gen0 = clearGen.get(uri) ?? 0;
  void runJob<FinishResult>((() => {
    const w = loadWave(uri);
    return { kind: 'finish', rate, durSec, full, audio, onsets: w?.onsets ?? null, hint: w?.hint ?? null, endKeySec: END_KEY_SEC } as FinishJob;
  })()).then(r => {
    const w = loadWave(uri);
    if (!w || (clearGen.get(uri) ?? 0) !== gen0) return;   // re-scan started meanwhile
    if (r.beats) {
      w.beats = r.beats;
      console.log('[spotify-key] beats', uri, { bpm: r.beats.bpm, confidence: r.beats.confidence, endNote: r.beats.endNote });
    }
    if (r.onsets) w.onsets = r.onsets as Onsets;
    if (r.tempo) {
      w.tempo = r.tempo;
      console.log('[spotify-key] tempo', uri, { bpm: mainBpm(r.tempo, durSec), sig: r.tempo.sections[0]?.sig, sections: r.tempo.sections.length, heardSec: r.tempo.heardSec });
    }
    const k = r.key;
    if (k) {
      const prev = w.key;
      // The note map (display only) always takes in what was just heard.
      const noteMap = (prev?.noteMap && prev.noteMap.length === k.heardMap.length)
        ? k.heardMap.map((col, i) => col ?? prev.noteMap![i] ?? null)
        : k.heardMap;
      // A shorter listen doesn't replace a better-informed key guess.
      if (prev && prev.heardSec > full.length + 5) {
        w.key = { ...prev, noteMap };
      } else if (k.all) {
        const end = k.end;
        w.key = {
          key: k.all.key as KeyName,
          confidence: k.all.confidence,
          candidates: k.all.candidates as KeyName[],
          heardSec: full.length,
          endKey: end && end.key !== k.all.key ? end.key as KeyName : undefined,
          endConfidence: end && end.key !== k.all.key ? end.confidence : undefined,
          at: Date.now(),
          profile: k.profile,
          noteMap,
        };
        w.keyMiss = undefined;
      }
      if (w.key) console.log('[spotify-key]', uri, { key: w.key.key, confidence: w.key.confidence, heardSec: w.key.heardSec });
    }
    dirty.add(uri);
    saveSoon();
  }).catch(e => console.warn('[spotify-key] analysis failed', e));
}

function startTap(): void {
  if (tap || Date.now() < retryAfter) return;
  const exe = helperPath();
  if (!fs.existsSync(exe)) {
    tapState = 'unavailable';
    tapReason = 'This build of Runway doesn’t include the waveform helper.';
    return;
  }
  tapState = 'starting';
  tapReason = undefined;
  buf = '';
  const child = spawn(exe, ['com.spotify.client', '--pcm'], { stdio: ['pipe', 'pipe', 'pipe'] });
  tap = child;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('A ')) {
        const sp1 = line.indexOf(' ', 2), sp2 = line.indexOf(' ', sp1 + 1);
        onPcm(Number(line.slice(2, sp1)), Number(line.slice(sp1 + 1, sp2)), line.slice(sp2 + 1));
      } else if (line.startsWith('L ')) {
        const [, w, d, p] = line.split(' ');
        onLevel(Number(w), Number(d), Number(p));
      } else if (line === 'R') {
        tapState = 'on';
      } else if (line.startsWith('E ')) {
        const code = line.split(' ')[1];
        tapState = code === 'perm' ? 'denied' : 'error';
        tapReason = code === 'perm'
          ? 'macOS hasn’t allowed Runway to hear Spotify. Open System Settings › Privacy & Security › Screen & System Audio Recording, turn on Runway, then quit and reopen Runway.'
          : line.slice(2);
        console.warn('[spotify-waveform]', line);
      }
    }
  });
  child.stderr.on('data', () => { /* helper logs nothing useful there */ });
  child.on('exit', () => {
    if (tap === child) tap = null;
    if (tapState === 'on' || tapState === 'starting') tapState = 'off';
    // Don't hammer a helper that keeps failing (e.g. permission refused).
    retryAfter = Date.now() + (tapState === 'denied' ? 60_000 : 5_000);
  });
  child.on('error', e => {
    tapState = 'error';
    tapReason = e.message;
  });
}

function stopTap(): void {
  if (!tap) return;
  try { tap.stdin.end(); } catch { /* ignore */ }
  const t = tap;
  setTimeout(() => { try { t.kill(); } catch { /* ignore */ } }, 1000);
  tap = null;
  if (tapState === 'on' || tapState === 'starting') tapState = 'off';
}

async function poll(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const T = 'ASCII character 9';
    const sentAt = Date.now();
    // Checks it's running first: talking to a closed Spotify would open it.
    const out = await osa([
      'if application "Spotify" is running then',
      'tell application "Spotify"',
      `set T to ${T}`,
      'return (id of current track) & T & (player state as text) & T & (player position as text) & T & (sound volume as text) & T & (duration of current track as text)',
      'end tell',
      'end if',
      'return ""',
    ]);
    const at = (sentAt + Date.now()) / 2;
    const [uri, st, pos, vol, dur] = out.split('\t');
    if (!uri) { anchor = null; idleSince ??= Date.now(); finishKey(); }
    else {
      const next: Anchor = {
        uri, posSec: num(pos ?? ''), at, volume: Math.round(num(vol ?? '')), playing: st === 'playing',
        durSec: num(dur ?? '') / 1000,
      };
      if (!Number.isFinite(next.posSec) || !Number.isFinite(next.durSec) || next.durSec <= 0) { anchor = null; return; }
      // A reading that took long to come back (Runway or Spotify busy) can't
      // say exactly when it was taken. Same song, same state: skip it rather
      // than mistake it for a jump (which throws away what was just heard).
      const rtt = Date.now() - sentAt;
      if (rtt > 600 && anchor && anchor.uri === next.uri && anchor.playing === next.playing) return;
      // A jump (or a new song): the playhead isn't where it should be.
      if (anchor && (anchor.uri !== next.uri
        || Math.abs(anchor.posSec + (anchor.playing ? (at - anchor.at) / 1000 : 0) - next.posSec) > 0.4 + rtt / 2000)) {
        jumpedAt = at;
        // What was heard since the last good reading was placed wrongly: undo it.
        revertSince(anchor.at);
        saveSoon();
      } else {
        // Confirmed: everything before this reading stays.
        pendingLevels = pendingLevels.filter(p => p.wall >= at);
      }
      prevVolume = anchor?.volume ?? null;
      anchor = next;
      if (next.playing) idleSince = null; else idleSince ??= Date.now();
      // Song changed or stopped: work out the key of what was heard.
      if (keyBuf && (keyBuf.uri !== next.uri || !next.playing)) finishKey();
    }
    if (anchor?.playing) startTap();
    else if (idleSince !== null && Date.now() - idleSince > IDLE_STOP_MS) stopTap();
  } catch {
    anchor = null;
  } finally {
    polling = false;
  }
}

export function spotifyWaveformEnable(on: boolean): SpotifyWaveformStatus {
  if (process.platform !== 'darwin') return spotifyWaveformStatus();
  enabled = on;
  if (on && !pollTimer) {
    retryAfter = 0;
    pollTimer = setInterval(() => { void poll(); }, POLL_MS);
    void poll();
  } else if (!on) {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    stopTap();
    anchor = null;
    tapState = 'off';
  }
  return spotifyWaveformStatus();
}

export function spotifyWaveformStatus(): SpotifyWaveformStatus {
  if (process.platform !== 'darwin') return { enabled: false, tap: 'unavailable', reason: 'Waveforms need a Mac (macOS 13 or newer).' };
  return { enabled, tap: tapState, reason: tapReason };
}

const tempoTried = new Map<string, string>();
export async function spotifyWaveformGet(uri: string, hint?: TempoHint | null): Promise<SpotifyWaveform | null> {
  const w = loadWave(uri);
  if (!w) return null;
  // A published tempo (MultiTracks) for this song: kept with the waveform so
  // later listens use it too. A new or changed one means measuring again.
  const hintChanged = hint && hint.bpm > 0 && (!w.hint || w.hint.bpm !== hint.bpm || w.hint.sig !== hint.sig);
  if (hintChanged) { w.hint = { bpm: hint.bpm, sig: hint.sig }; w.tempo = undefined; dirty.add(uri); saveSoon(); }
  // No current tempo (new detector, new hint): measure again from the saved
  // beat curve, in the helper (once per state, not on every request).
  if (!w.tempo && w.onsets) {
    const state = `${w.onsets.heard.reduce((x, y) => x + y, 0)}|${w.hint?.bpm ?? ''}|${w.hint?.sig ?? ''}`;
    if (tempoTried.get(uri) !== state) {
      tempoTried.set(uri, state);
      const t = await tempoFromOnsets(w.onsets, w.hint);
      if (t && !w.tempo) { w.tempo = t; dirty.add(uri); saveSoon(); }
    }
  }
  return { binSec: BIN_SEC, durationSec: w.durationSec, peaks: w.peaks, coverage: coverage(w), key: w.key, keyMiss: w.keyMiss, beats: w.beats, tempo: w.tempo };
}

/**
 * Re-scan: what's heard of the song from now on replaces its drawing
 * (instead of only ever raising it), so old wrong bits go away where the
 * song is heard again. Parts not played this time keep their drawing.
 */
export function spotifyWaveformClear(uri: string): void {
  redraw.set(uri, new Set());
}

/** How much of each song has a waveform (0…1). */
export function spotifyWaveformCoverage(uris: string[], edgesSec?: number): Record<string, number> {
  const res: Record<string, number> = {};
  const e = typeof edgesSec === 'number' && edgesSec > 0 ? edgesSec : undefined;
  for (const u of uris.slice(0, 2000)) if (typeof u === 'string') res[u] = coverage(loadWave(u), e);
  return res;
}

/** Detected main tempo (BPM) for these songs, from what Runway heard. */
export function spotifyWaveformTempos(uris: string[]): Record<string, number> {
  const res: Record<string, number> = {};
  for (const u of uris.slice(0, 2000)) {
    if (typeof u !== 'string') continue;
    const w = loadWave(u);
    if (!w) continue;
    // Out of date (new detector): measured again in the background, one at
    // a time; the old number isn't shown as if it were current.
    // (Only with the helper: re-measuring a whole list here would stall Runway.)
    if (!w.tempo && w.onsets) { if (getWorker()) queueRetempo(u); continue; }
    const b = mainBpm(w.tempo, w.durationSec);
    if (b) res[u] = b;
  }
  return res;
}

const retempoQueue: string[] = [];
let retempoBusy = false;
function queueRetempo(uri: string): void {
  if (!retempoQueue.includes(uri)) retempoQueue.push(uri);
  if (retempoBusy) return;
  retempoBusy = true;
  void (async () => {
    // One at a time, in the helper, so a long list never stalls Runway.
    while (retempoQueue.length) {
      const u = retempoQueue.shift()!;
      const w = loadWave(u);
      if (!w || w.tempo || !w.onsets) continue;
      const state = `${w.onsets.heard.reduce((x, y) => x + y, 0)}|${w.hint?.bpm ?? ''}|${w.hint?.sig ?? ''}`;
      if (tempoTried.get(u) === state) continue;
      tempoTried.set(u, state);
      const t = await tempoFromOnsets(w.onsets, w.hint);
      if (t && !w.tempo) { w.tempo = t; dirty.add(u); saveSoon(); }
    }
    retempoBusy = false;
  })();
}

/** Detected keys (from what Runway heard) for these songs. */
export function spotifyWaveformKeys(uris: string[]): Record<string, SpotifyKeyGuess> {
  const res: Record<string, SpotifyKeyGuess> = {};
  for (const u of uris.slice(0, 2000)) {
    if (typeof u !== 'string') continue;
    const k = loadWave(u)?.key;
    if (k) res[u] = k;
  }
  return res;
}

// ── Moving waveforms between computers (config export, playlist export) ──

/** Where waveform captures are kept, after writing out anything still in memory. */
export function spotifyWaveformFolder(): string {
  saveNow();
  return dir();
}

/** Every saved waveform, by Spotify track id, exactly as stored on disk. */
export function spotifyWaveformExportAll(): Record<string, unknown> {
  saveNow();
  const out: Record<string, unknown> = {};
  let names: string[] = [];
  try { names = fs.readdirSync(dir()); } catch { return out; }
  for (const name of names) {
    const m = name.match(/^([A-Za-z0-9]+)\.json$/);
    if (!m) continue;
    try { out[m[1]] = JSON.parse(fs.readFileSync(path.join(dir(), name), 'utf8')); } catch { /* skip a damaged file */ }
  }
  return out;
}

const heardBins = (raw: unknown): number => {
  const peaks = (raw as { peaks?: unknown })?.peaks;
  return Array.isArray(peaks) ? peaks.reduce((n: number, v) => n + (typeof v === 'number' && v >= 0 ? 1 : 0), 0) : -1;
};

/**
 * Brings in waveforms from another computer. A song with no waveform here
 * takes the imported one; a song that has one keeps whichever has heard
 * more of the song. Never touches a song that is being recorded right now.
 */
export function spotifyWaveformImport(entries: Record<string, unknown>): { added: number; updated: number; kept: number } {
  saveNow();
  const res = { added: 0, updated: 0, kept: 0 };
  try { fs.mkdirSync(dir(), { recursive: true }); } catch { /* ignore */ }
  for (const [id, raw] of Object.entries(entries ?? {})) {
    if (!/^[A-Za-z0-9]+$/.test(id)) continue;
    const incoming = heardBins(raw);
    if (incoming < 0 || typeof (raw as { durationSec?: unknown }).durationSec !== 'number') continue;
    const uri = `spotify:track:${id}`;
    const file = path.join(dir(), `${id}.json`);
    let local = -1;
    try { local = heardBins(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* none here yet */ }
    if (anchor?.uri === uri || incoming <= local) { res.kept++; continue; }
    try {
      fs.writeFileSync(file, JSON.stringify(raw));
      waves.delete(uri);
      missing.delete(uri);
      if (local < 0) res.added++; else res.updated++;
    } catch { /* disk full etc. */ }
  }
  return res;
}

export function spotifyWaveformShutdown(): void {
  finishKey();
  saveNow();   // don't lose the last few seconds' drawing
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  stopTap();
}
