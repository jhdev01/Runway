/**
 * Heavy listening analysis for Spotify songs, run in its own process
 * (Electron utilityProcess) so Runway never stalls while it works: the beat
 * curve, tempo, ending beats and key of what was just heard can take a few
 * seconds on a long song, and on Runway's main process that froze the app.
 *
 * Pure number crunching on the shared modules; no Electron, no files.
 * The same functions are used inline when the helper can't be started.
 */
import { detectKey, extractKeyFeatures, scoreKeyFeatures } from '../shared/keyDetect';
import { analyzeBeats, onsetCurve, type BeatInfo } from '../shared/beats';
import { analyzeOnsets, type TempoHint, type TempoMap } from '../shared/tempo';
import { profileOf, noteMapOf } from '../shared/keyLearn';

export interface OnsetsData { hopSec: number; lead: number; flux: Float32Array; low: Float32Array; heard: Uint8Array }

export interface FinishJob {
  kind: 'finish';
  rate: number;
  durSec: number;
  /** Song seconds heard (sorted); `audio` holds them back to back, `rate` samples each. */
  full: number[];
  audio: Float32Array;
  onsets: OnsetsData | null;
  hint: TempoHint | null;
  endKeySec: number;
}
export interface TempoJob { kind: 'tempo'; onsets: OnsetsData; hint: TempoHint | null }

type Guess = { key: string; confidence: number; candidates: string[] } | null;
export interface FinishResult {
  beats: BeatInfo | null;
  onsets: OnsetsData | null;
  tempo: TempoMap | null;
  key: null | {
    all: Guess;
    end: Guess;
    profile: ReturnType<typeof profileOf>;
    heardMap: ReturnType<typeof noteMapOf>;
  };
}

const guessOf = (r: ReturnType<typeof detectKey>): Guess => r
  ? { key: r.key, confidence: Math.round(r.confidence * 100) / 100, candidates: r.candidates.slice(0, 3).map(c => c.key) }
  : null;

/** The tempo from everything heard of a song (needs 20 s or more). */
export function tempoFromOnsets(o: OnsetsData, hint?: TempoHint | null): TempoMap | null {
  const heardSec = Math.round(o.heard.reduce((x, y) => x + y, 0) * o.hopSec);
  if (heardSec < 20) return null;
  try {
    const m = analyzeOnsets({ hopSec: o.hopSec, lead: o.lead, flux: Float64Array.from(o.flux), low: Float64Array.from(o.low) }, 0, hint);
    return m ? { ...m, heardSec } : null;
  } catch { return null; }
}

export function runFinish(job: FinishJob): FinishResult {
  const { rate, durSec, full, audio } = job;
  const at = new Map<number, number>();
  full.forEach((s, i) => at.set(s, i));
  const join = (secs: number[]) => {
    const out = new Float32Array(secs.length * rate);
    secs.forEach((s, i) => { const k = at.get(s)!; out.set(audio.subarray(k * rate, (k + 1) * rate), i * rate); });
    return out;
  };
  const res: FinishResult = { beats: null, onsets: job.onsets, tempo: null, key: null };

  // Ending beats: the longest unbroken stretch that ends last.
  try {
    const tail = full.filter(s => s >= durSec - job.endKeySec - 15);
    let runStart = tail.length - 1;
    while (runStart > 0 && tail[runStart - 1] === tail[runStart] - 1) runStart--;
    const run = tail.slice(runStart);
    if (run.length >= 10) res.beats = analyzeBeats(join(run), rate, run[0]);
  } catch { /* skip */ }

  // This listen's beat curve, added in place to everything heard before.
  try {
    const runs: number[][] = [];
    for (const sec of full) {
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1] === sec - 1) last.push(sec); else runs.push([sec]);
    }
    let o = job.onsets;
    for (const r of runs.filter(x => x.length >= 8)) {
      const oc = onsetCurve(join(r), rate);
      if (!oc) continue;
      const nAll = Math.ceil(durSec / oc.hopSec) + 1;
      if (!o || Math.abs(o.hopSec - oc.hopSec) > 1e-6 || o.flux.length !== nAll) {
        o = { hopSec: oc.hopSec, lead: oc.lead, flux: new Float32Array(nAll), low: new Float32Array(nAll), heard: new Uint8Array(nAll) };
      }
      const f0 = Math.round(r[0] / oc.hopSec);
      // The first second of each stretch is the curve settling in: skipped.
      for (let i = Math.round(1 / oc.hopSec); i < oc.flux.length; i++) {
        const k = f0 + i;
        if (k < 0 || k >= nAll) continue;
        o.flux[k] = oc.flux[i]; o.low[k] = oc.low[i]; o.heard[k] = 1;
      }
    }
    res.onsets = o;
    res.tempo = o ? tempoFromOnsets(o, job.hint) : null;
  } catch { /* skip */ }

  // Key, the ending's key and the note map.
  try {
    const feats = extractKeyFeatures(join(full), rate);
    if (feats) {
      const heardMap = noteMapOf(feats, durSec, t => {
        const c = Math.floor(t);
        return c < full.length ? full[c] + (t - c) : null;
      });
      const allRes = scoreKeyFeatures(feats);
      const tailSecs = full.filter(s => s >= durSec - job.endKeySec);
      const end = tailSecs.length >= 12 ? guessOf(detectKey(join(tailSecs), rate)) : null;
      res.key = { all: guessOf(allRes), end, profile: profileOf(allRes), heardMap };
    }
  } catch { /* skip */ }
  return res;
}

// ── As a helper process ─────────────────────────────────────────────────
const port = (process as unknown as { parentPort?: { on: (ev: 'message', cb: (e: { data: unknown }) => void) => void; postMessage: (m: unknown) => void } }).parentPort;
if (port) {
  port.on('message', (e) => {
    const msg = e.data as { id: number; job: FinishJob | TempoJob };
    try {
      const out = msg.job.kind === 'finish' ? runFinish(msg.job) : tempoFromOnsets(msg.job.onsets, msg.job.hint);
      port.postMessage({ id: msg.id, ok: true, out });
    } catch (err) {
      port.postMessage({ id: msg.id, ok: false, error: String(err) });
    }
  });
}
