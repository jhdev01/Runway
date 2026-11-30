/**
 * Tempo maps: a song's tempo over time, including songs that speed up or
 * slow down (a final ritardando is the usual one in worship sets).
 *
 * A map is a list of sections. Each section starts ON a beat at `startSec`
 * and runs to the next section's start (the last one to the end of the
 * song). A section either holds one tempo (`bpm`) or changes gradually from
 * `bpm` to `bpmEnd` across its length. The first section's grid also runs
 * back to the start of the song.
 *
 * Detection (analyzeTempoMap) works from mono audio:
 *   1. onset curve (spectral flux), see beats.ts;
 *   2. the song's main tempo from the whole curve;
 *   3. the local tempo in short overlapping windows, kept near the main
 *      tempo so half / double time can't creep in;
 *   4. windows grouped into steady stretches; the stretches between two
 *      different tempos become gradual changes;
 *   5. each steady stretch's tempo refined over its whole length (this is
 *      what gets a value like 87.4 right), and each section's first beat
 *      lined up with the hits.
 *
 * Pure functions, no I/O. Nothing here changes any timing by itself: the
 * map is only used to draw beats, to place a suggested 0:00 on a beat, and
 * to snap 0:00 marks the operator sets.
 */
import { onsetCurve } from './beats';

export interface TempoSection {
  /** A beat: where this section's grid starts (seconds, song time). */
  startSec: number;
  bpm: number;
  /** Set when the tempo changes gradually across the section, to this value at its end. */
  bpmEnd?: number;
  /**
   * Time signature from here on (default 4/4). In 6/8 and 12/8 a beat is a
   * dotted quarter (three eighths), so `bpm` counts dotted quarters.
   */
  sig?: TimeSig;
  /**
   * Beats from this section's start to the first "1" of a bar (0 = it
   * starts on a 1). When unset, bar counting carries on from the section
   * before (or starts on the section's first beat for the first section).
   */
  downbeat?: number;
}

export type TimeSig = '4/4' | '3/4' | '6/8' | '2/4' | '12/8' | '5/4';
export const TIME_SIGS: TimeSig[] = ['4/4', '3/4', '6/8', '2/4', '12/8', '5/4'];
/** Counted beats in one bar (6/8 = two dotted-quarter beats). */
export function beatsPerBar(sig: TimeSig | undefined): number {
  switch (sig) {
    case '3/4': return 3;
    case '2/4': case '6/8': return 2;
    case '5/4': return 5;
    default: return 4;
  }
}
/** Eighth notes per beat in compound time (6/8, 12/8), else 1. */
export const subdivOf = (sig: TimeSig | undefined) => (sig === '6/8' || sig === '12/8' ? 3 : 1);
/** Time signature at `t`. */
export function sigAt(map: TempoMap, t: number): TimeSig {
  let cur: TimeSig = '4/4';
  for (const x of sorted(map)) { if (x.startSec <= t + 1e-6) cur = x.sig ?? cur; }
  return cur;
}

export interface TempoMap {
  sections: TempoSection[];
  /** 0…1: how clearly the beat stood out (detected maps only). */
  confidence?: number;
  /** Seconds of audio the detection heard (detected maps only). */
  heardSec?: number;
  /** Detector version (detected maps only); older saved maps are re-detected. */
  v?: number;
  /** Detected with a published tempo (MultiTracks) that the audio agreed with. */
  hinted?: boolean;
  /** Locked by the operator: nothing changes it until it's unlocked. */
  locked?: boolean;
}

/** Bumped when detection changes enough that saved results should be redone. */
export const TEMPO_ALGO = 6;

export const BPM_MIN = 40;
export const BPM_MAX = 220;
export const clampBpm = (v: number) => Math.max(BPM_MIN, Math.min(BPM_MAX, Math.round(v * 100) / 100));

const sorted = (m: TempoMap) => m.sections.slice().sort((a, b) => a.startSec - b.startSec);

/** Tempo at `t` (seconds). */
export function bpmAt(map: TempoMap, t: number, durSec = Infinity): number {
  const s = sorted(map);
  if (s.length === 0) return 0;
  let i = 0;
  while (i + 1 < s.length && s[i + 1].startSec <= t) i++;
  const sec = s[i];
  if (sec.bpmEnd === undefined || t <= sec.startSec) return sec.bpm;
  const end = s[i + 1]?.startSec ?? durSec;
  if (!isFinite(end) || end <= sec.startSec) return sec.bpm;
  const f = Math.min(1, (t - sec.startSec) / (end - sec.startSec));
  return sec.bpm + (sec.bpmEnd - sec.bpm) * f;
}

/** The tempo that covers most of the song (for lists and the Library). */
export function mainBpm(map: TempoMap | undefined | null, durSec?: number): number | null {
  if (!map || map.sections.length === 0) return null;
  const s = sorted(map);
  let best = s[0], bestLen = -1;
  s.forEach((sec, i) => {
    const len = (s[i + 1]?.startSec ?? durSec ?? sec.startSec + 60) - (i === 0 ? 0 : sec.startSec);
    if (sec.bpmEnd === undefined && len > bestLen) { best = sec; bestLen = len; }
  });
  return Math.round(best.bpm * 10) / 10;
}

/** Every beat in [0, durSec), from the map. */
export function beatsFromMap(map: TempoMap, durSec: number): number[] {
  const s = sorted(map).filter(x => x.bpm >= BPM_MIN && x.bpm <= BPM_MAX);
  if (s.length === 0 || !(durSec > 0)) return [];
  const out: number[] = [];
  // Back from the first section's start to 0.
  const p0 = 60 / s[0].bpm;
  const back: number[] = [];
  for (let t = s[0].startSec - p0; t >= -1e-6; t -= p0) back.push(t);
  out.push(...back.reverse());
  for (let i = 0; i < s.length; i++) {
    const end = Math.min(durSec, s[i + 1]?.startSec ?? durSec);
    let t = s[i].startSec;
    let guard = 0;
    while (t < end - 1e-6 && guard++ < 5000) {
      if (t >= 0) out.push(t);
      const b = bpmAt(map, t, durSec);
      t += 60 / Math.max(BPM_MIN, b);
    }
  }
  return out.map(t => Math.round(t * 1000) / 1000);
}

/** The beat nearest `t`, or `t` when there are no beats. */
export function nearestBeat(beats: number[], t: number): number {
  let best = t, d = Infinity;
  // Beats are sorted: binary search for speed on long songs.
  let lo = 0, hi = beats.length - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (beats[m] < t) lo = m + 1; else hi = m; }
  for (const i of [lo - 1, lo, lo + 1]) {
    const b = beats[i];
    if (b !== undefined && Math.abs(b - t) < d) { d = Math.abs(b - t); best = b; }
  }
  return best;
}

/** Split the section that contains `t` at the beat nearest `t` (same tempo either side). */
export function splitAt(map: TempoMap, t: number, durSec: number): TempoMap {
  const beats = beatsFromMap(map, durSec);
  const at = nearestBeat(beats, t);
  const s = sorted(map);
  if (s.some(x => Math.abs(x.startSec - at) < 0.05)) return map;
  const bpm = Math.round(bpmAt(map, at, durSec) * 10) / 10;
  const out = s.map(x => ({ ...x }));
  // A gradual section that's split: the first part now ends at the split tempo.
  const i = out.findIndex((x, k) => x.startSec <= at && (out[k + 1]?.startSec ?? Infinity) > at);
  const inner = i >= 0 ? out[i] : undefined;
  const newSec: TempoSection = { startSec: at, bpm, ...(inner?.bpmEnd !== undefined ? { bpmEnd: inner.bpmEnd } : {}), ...(inner?.sig ? { sig: inner.sig } : {}) };
  if (inner?.bpmEnd !== undefined) inner.bpmEnd = bpm;
  out.push(newSec);
  return { sections: out.sort((a, b) => a.startSec - b.startSec) };
}

/** Half / double every tempo in the map. */
export function scaleMap(map: TempoMap, f: number): TempoMap {
  return { sections: map.sections.map(x => ({ ...x, bpm: clampBpm(x.bpm * f), ...(x.bpmEnd !== undefined ? { bpmEnd: clampBpm(x.bpmEnd * f) } : {}) })) };
}

/** A tempo from tap times (seconds). Needs 4+ taps; ignores a long pause. */
export function tapTempo(taps: number[]): number | null {
  const recent: number[] = [];
  for (let i = taps.length - 1; i > 0; i--) {
    const d = taps[i] - taps[i - 1];
    if (d > 2 || d < 0.2) break;
    recent.push(d);
  }
  if (recent.length < 3) return null;
  const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
  return clampBpm(60 / avg);
}

// ── Detection ─────────────────────────────────────────────────────────

/** Comb score for a period (frames) over flux[a..b): how well hits repeat at this spacing. */
function combScore(flux: Float64Array, a: number, b: number, period: number): number {
  let s = 0, n = 0;
  for (const [mult, wgt] of [[1, 1], [2, 0.5], [3, 0.4], [4, 0.35]] as const) {
    const lag = period * mult;
    const l0 = Math.floor(lag), fr = lag - l0;
    for (let i = a; i + l0 + 1 < b; i++) {
      s += wgt * flux[i] * (flux[i + l0] * (1 - fr) + flux[i + l0 + 1] * fr);
      n += wgt;
    }
  }
  return n ? s / n : 0;
}

/** Plain autocorrelation of flux[a..b) at one lag (frames), per frame. */
function lagScore(flux: Float64Array, a: number, b: number, lag: number): number {
  const l0 = Math.floor(lag), fr = lag - l0;
  let s = 0, n = 0;
  for (let i = a; i + l0 + 1 < b; i++, n++) s += flux[i] * (flux[i + l0] * (1 - fr) + flux[i + l0 + 1] * fr);
  return n ? s / n : 0;
}
/** Best of a lag ±2 % (tempo isn't exact). */
const lagPeak = (flux: Float64Array, a: number, b: number, lag: number) => {
  let m = 0;
  for (let f = 0.98; f <= 1.0201; f += 0.005) m = Math.max(m, lagScore(flux, a, b, lag * f));
  return m;
};

/**
 * Meter from the whole onset curve, given the main beat `g` (BPM) the
 * tempo search found. Finds the eighth-note pulse, then whether eighths
 * group in threes (6/8, 12/8) or twos; and in simple time, whether beats
 * group in threes (3/4). A 6/8 song often reads as 1½ or 2 eighths per
 * "beat" (Hope Is Alive came out 80.7 / 107.8); this puts it back on the
 * dotted quarter.
 */
function detectMeter(flux: Float64Array, low: Float64Array, hopSec: number, g: number): { beatBpm: number; sig: TimeSig } {
  const nF = flux.length;
  // Mean taken out, so a lag that lines hits up stands out from one that doesn't.
  const centre = (a: Float64Array) => { const m = a.reduce((x, y) => x + y, 0) / (a.length || 1); return a.map(v => v - m); };
  const fC = centre(flux), lC = centre(low);
  const L = (a: Float64Array, bpm: number) => lagPeak(a, 0, nF, 60 / bpm / hopSec);
  // The eighth pulse: the FASTEST of the usual relations to the main beat
  // that still repeats strongly (a pulse also repeats at 2× its spacing,
  // so "strongest" alone would pick a slower one).
  // (The main beat itself can be the eighths when it's fast: 161 in 6/8.)
  const cands = [3 * g, 2 * g, 1.5 * g, ...(g >= 120 ? [g] : [])].filter(e => e >= 100 && e <= 420).map(e => ({ e, v: L(fC, e) }));
  const top = Math.max(0, ...cands.map(c => c.v));
  const e = top > 0 ? cands.find(c => c.v >= top * 0.8)!.e : 0;
  // Grouping is judged on both the whole sound and the low end (kick, bass).
  const grp = (bpm: number) => L(fC, bpm) + 2 * L(lC, bpm);
  if (e > 0) {
    // Three eighths (dotted quarter) against two (quarter).
    const three = grp(e / 3) + 0.5 * grp(e / 6);
    const two = grp(e / 2) + 0.5 * grp(e / 4);
    const beat = e / 3;
    if (three > two * 1.05 && beat >= 40 && beat <= 110) {
      // Two dotted-quarter beats per bar unless four group clearly better.
      return { beatBpm: beat, sig: grp(beat / 4) > grp(beat / 2) * 1.15 ? '12/8' : '6/8' };
    }
  }
  // Simple time: 3/4 or 4/4 is decided once the beats are placed (markBars).
  return { beatBpm: g, sig: '4/4' };
}

/** Best tempo in [lo, hi] over flux[a..b), with a parabolic refinement. */
function bestTempo(flux: Float64Array, hopSec: number, a: number, b: number, lo: number, hi: number, step: number): { bpm: number; score: number; sharp: number } | null {
  const xs: number[] = [], ys: number[] = [];
  for (let bpm = lo; bpm <= hi + 1e-9; bpm += step) { xs.push(bpm); ys.push(combScore(flux, a, b, 60 / bpm / hopSec)); }
  if (ys.length < 3) return null;
  let k = 0;
  for (let i = 1; i < ys.length; i++) if (ys[i] > ys[k]) k = i;
  if (!(ys[k] > 0)) return null;
  let bpm = xs[k];
  if (k > 0 && k < ys.length - 1) {
    const den = ys[k - 1] - 2 * ys[k] + ys[k + 1];
    if (den < 0) bpm += (step * (ys[k - 1] - ys[k + 1])) / (2 * den);
  }
  const mean = ys.reduce((x, y) => x + y, 0) / ys.length;
  return { bpm, score: ys[k], sharp: mean > 0 ? ys[k] / mean : 1 };
}

/** Grid positions (frames) from `start` across [start, end) at a tempo that may change linearly. */
function gridFrames(start: number, end: number, hopSec: number, bpm: number, bpmEnd?: number): number[] {
  const out: number[] = [];
  let t = start, guard = 0;
  while (t < end && guard++ < 10000) {
    out.push(t);
    const f = end > start ? (t - start) / (end - start) : 0;
    const b = bpmEnd === undefined ? bpm : bpm + (bpmEnd - bpm) * f;
    t += 60 / b / hopSec;
  }
  return out;
}

const fluxAt = (flux: Float64Array, x: number) => {
  // Best of a small neighbourhood: hits don't sit exactly on a frame.
  const c = Math.round(x);
  return Math.max(flux[c - 1] ?? 0, flux[c] ?? 0, flux[c + 1] ?? 0);
};

/** Shift (frames, within one beat) that lines the grid up with the hits best. */
function bestPhase(flux: Float64Array, hopSec: number, start: number, end: number, bpm: number, bpmEnd?: number): number {
  const period = 60 / bpm / hopSec;
  let best = 0, bestSum = -1;
  for (let ph = -period / 2; ph < period / 2; ph += 0.5) {
    let s = 0;
    for (const x of gridFrames(start + ph, end, hopSec, bpm, bpmEnd)) s += fluxAt(flux, x);
    if (s > bestSum) { bestSum = s; best = ph; }
  }
  return best;
}

/** a minus its moving average (±half), negatives dropped. */
function lift(a: Float64Array, half: number): Float64Array {
  const n = a.length, out = new Float64Array(n);
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + a[i];
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half), hi = Math.min(n, i + half + 1);
    out[i] = Math.max(0, a[i] - (pre[hi] - pre[lo]) / (hi - lo));
  }
  return out;
}

const median = (xs: number[]) => {
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The tempo map of `samples` (mono, any rate; ~11 kHz is plenty) that start
 * at `offsetSec` in the song. Returns null when there's no clear beat.
 */
export function analyzeTempoMap(samples: Float32Array, rate: number, offsetSec = 0, hint?: TempoHint | null): TempoMap | null {
  const oc0 = onsetCurve(samples, rate);
  return oc0 ? analyzeOnsets(oc0, offsetSec, hint) : null;
}

/** A published tempo (Runway's terms: 6/8 in dotted quarters) to steer detection. */
export interface TempoHint { bpm: number; sig: TimeSig }

/** An onset curve (see beats.ts onsetCurve): frames `hopSec` apart, `lead` seconds late. */
export interface OnsetFrames { flux: Float64Array; low: Float64Array; hopSec: number; lead: number }

/**
 * The tempo map from an onset curve whose frame 0 is at `offsetSec` in the
 * song. Frames that weren't heard can be 0 (Spotify songs build one curve
 * over every time they're played).
 */
export function analyzeOnsets(oc0: OnsetFrames, offsetSec = 0, hint?: TempoHint | null): TempoMap | null {
  const { hopSec, lead } = oc0;
  if (oc0.flux.length * hopSec < 6) return null;
  // Only what stands out from the moment around it: real music never goes
  // quiet between hits, and without this every tempo scored about the same
  // (the steady part swamped the comb), so 118 could come out 88.5.
  const oc = { ...oc0, flux: lift(oc0.flux, Math.round(0.4 / hopSec)), low: lift(oc0.low, Math.round(0.4 / hopSec)) };
  const flux = oc.flux;
  const nF = flux.length;
  // For placing beats (not for the tempo): low-band hits count extra, so the
  // grid sits on the kick / bass rather than on off-beat hi-hats or strums.
  const norm = (a: Float64Array) => { const m = a.reduce((x, y) => Math.max(x, y), 0) || 1; return a.map(v => v / m); };
  const fN = norm(flux), lN = norm(oc.low);
  const place = new Float64Array(nF);
  for (let i = 0; i < nF; i++) place[i] = fN[i] + 2 * lN[i];
  const toSec = (frame: number) => offsetSec + frame * hopSec + lead;

  // 2. Main tempo, preferring worship tempos (centre 80): tuned on 27 real
  // worship songs against MultiTracks' published tempos (24 of 27 right;
  // the misses were two 128s read as 64, which a MultiTracks hint fixes).
  let main: { bpm: number; score: number } | null = null;
  for (let bpm = 55; bpm <= 190; bpm += 0.5) {
    const sc = combScore(flux, 0, nF, 60 / bpm / hopSec) * Math.exp(-0.5 * Math.pow(Math.log2(bpm / 80) / 0.5, 2));
    if (!main || sc > main.score) main = { bpm, score: sc };
  }
  if (!main || !(main.score > 0)) return null;
  // A published tempo (MultiTracks) that is what Runway heard, or a simple
  // relative of it (double, half, 2/3...), settles the level and the time
  // signature; the beats are still placed from the audio. Anything else is
  // a different version: the hint is ignored.
  const HINT_RATIOS = [1, 2, 0.5, 1.5, 2 / 3, 4 / 3, 0.75, 3, 1 / 3];
  const useHint = !!hint && HINT_RATIOS.some(x => Math.abs(main!.bpm * x - hint.bpm) <= hint.bpm * 0.02);
  const meter = useHint ? { beatBpm: hint!.bpm, sig: hint!.sig } : detectMeter(flux, oc.low, hopSec, main.bpm);
  const g = meter.beatBpm;

  // 3. Local tempo in 8 s windows every 2 s.
  const win = Math.round(8 / hopSec), hopW = Math.round(2 / hopSec);
  const energyThr = (flux.reduce((a, b) => a + b, 0) / nF) * 0.25;
  type W = { c: number; bpm: number; sharp: number };
  const wins: W[] = [];
  for (let a = 0; a + win <= nF || (a === 0 && nF > win / 2); a += hopW) {
    const b = Math.min(nF, a + win);
    let e = 0;
    for (let i = a; i < b; i++) e += flux[i];
    if (e / (b - a) < energyThr) continue;   // quiet: nothing to measure
    // Only ±15 %: wider let a shuffle or triplet feel read as 3/4 or 4/3 of
    // the tempo (100 heard as 75), which showed up as false tempo changes.
    const r = bestTempo(flux, hopSec, a, b, g * 0.86, g * 1.16, 0.25);
    if (r && r.sharp > 1.15) wins.push({ c: (a + b) / 2, bpm: r.bpm, sharp: r.sharp });
    if (b === nF) break;
  }
  if (wins.length === 0) {
    const start = bestPhase(place, hopSec, 0, nF, g);
    const one: TempoSection[] = [{ startSec: round3(toSec(Math.max(0, start))), bpm: round1(g) }];
    markBars(one, meter.sig, oc.low, flux, hopSec, toSec, useHint);
    return { sections: one, confidence: 0.2, heardSec: Math.round(nF * hopSec), v: TEMPO_ALGO };
  }
  // Light smoothing: median of 3.
  const sm = wins.map((w, i) => ({ ...w, bpm: median([wins[i - 1]?.bpm ?? w.bpm, w.bpm, wins[i + 1]?.bpm ?? w.bpm]) }));

  // 4. Steady stretches: neighbours within 1.8 % of the stretch's median.
  type G = { from: number; to: number; vals: number[] };
  const groups: G[] = [];
  for (let i = 0; i < sm.length; i++) {
    const cur = groups[groups.length - 1];
    if (cur && Math.abs(sm[i].bpm - median(cur.vals)) <= median(cur.vals) * 0.018) { cur.to = i; cur.vals.push(sm[i].bpm); }
    else groups.push({ from: i, to: i, vals: [sm[i].bpm] });
  }
  // A stretch needs 4 windows (~14 s) to count as steady; shorter ones are part of a change.
  const steady = groups.filter(x => x.vals.length >= 4);
  type Raw = { aF: number; bF: number; bpm: number; bpmEnd?: number };
  const raw: Raw[] = [];
  const edge = (i: number) => sm[i].c;
  if (steady.length === 0) {
    raw.push({ aF: 0, bF: nF, bpm: median(sm.map(w => w.bpm)) });
  } else {
    let prevEnd = 0;
    steady.forEach((st, k) => {
      const aF = k === 0 ? 0 : Math.round(edge(st.from) - win / 2);
      if (k > 0 && aF > prevEnd + hopW) {
        // The windows between two steady stretches: a gradual change.
        raw.push({ aF: prevEnd, bF: aF, bpm: raw[raw.length - 1].bpm, bpmEnd: median(st.vals) });
      }
      raw.push({ aF: Math.max(prevEnd, aF), bF: Math.round(edge(st.to) + win / 2), bpm: median(st.vals) });
      prevEnd = raw[raw.length - 1].bF;
    });
    // Windows after the last steady stretch that keep moving: a change to the end.
    const lastSt = steady[steady.length - 1];
    const tail = sm.slice(lastSt.to + 1);
    if (tail.length >= 1) {
      const endBpm = tail[tail.length - 1].bpm;
      const lastBpm = median(lastSt.vals);
      if (Math.abs(endBpm - lastBpm) > lastBpm * 0.03) {
        const r = raw[raw.length - 1];
        const changeAt = Math.round(edge(lastSt.to + 1) - win / 2);
        r.bF = Math.min(r.bF, changeAt);
        raw.push({ aF: r.bF, bF: nF, bpm: lastBpm, bpmEnd: endBpm });
      } else raw[raw.length - 1].bF = nF;
    } else raw[raw.length - 1].bF = nF;
    // Same story before the first steady stretch (a slow start).
    const head = sm.slice(0, steady[0].from);
    if (head.length >= 2) {
      const startBpm = head[0].bpm, firstBpm = raw[0].bpm;
      if (Math.abs(startBpm - firstBpm) > firstBpm * 0.03) {
        const cut = Math.round(edge(steady[0].from) - win / 2);
        raw[0].aF = cut;
        raw.unshift({ aF: 0, bF: cut, bpm: startBpm, bpmEnd: firstBpm });
      }
    }
  }
  // Merge neighbouring steady sections that ended up within 3 % (a live
  // band drifts that much without anyone calling it a tempo change).
  const mergeSteady = () => {
    for (let i = raw.length - 1; i > 0; i--) {
      const a = raw[i - 1], b = raw[i];
      if (a.bpmEnd === undefined && b.bpmEnd === undefined && Math.abs(a.bpm - b.bpm) <= a.bpm * 0.03) { a.bF = b.bF; raw.splice(i, 1); }
    }
  };
  mergeSteady();

  // Several short steady bits in a row that keep moving the same way are
  // really one gradual change (a song speeding up over 30 s, say).
  for (let i = 0; i + 1 < raw.length; i++) {
    let j = i;
    const short = (r: Raw) => r.bpmEnd === undefined && (r.bF - r.aF) * hopSec < 22;
    while (j + 1 < raw.length && short(raw[j]) && short(raw[j + 1])
      && Math.sign(raw[j + 1].bpm - raw[j].bpm) === Math.sign((raw[i + 1]?.bpm ?? 0) - raw[i].bpm)) j++;
    if (j - i >= 2) {
      const first = raw[i], last = raw[j];
      raw.splice(i, j - i + 1, { aF: first.aF, bF: last.bF, bpm: first.bpm, bpmEnd: last.bpm });
    }
  }

  // Most songs hold one tempo, so a change has to earn its place: over its
  // own stretch, its grid must land on the hits clearly better (12 %) than
  // the song's main tempo does. Otherwise it's the main tempo.
  if (raw.length > 1) {
    const lenOf = (r: Raw) => r.bF - r.aF;
    const byBpm = new Map<number, number>();
    for (const r of raw) if (r.bpmEnd === undefined) byBpm.set(r.bpm, (byBpm.get(r.bpm) ?? 0) + lenOf(r));
    const mainB = [...byBpm.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? g;
    const perBeat = (aF: number, bF: number, bpm: number, bpmEnd?: number) => {
      const ph = bestPhase(place, hopSec, aF, bF, bpm, bpmEnd);
      const xs = gridFrames(aF + ph, bF, hopSec, bpm, bpmEnd);
      return xs.length ? xs.reduce((a, x) => a + fluxAt(place, x), 0) / xs.length : 0;
    };
    for (const r of raw) {
      if (r.bpmEnd === undefined && Math.abs(r.bpm - mainB) <= mainB * 0.03) continue;
      // A gradual change (a ritardando) needs less proof than a jump to a new tempo.
      const need = r.bpmEnd !== undefined ? 1.04 : 1.12;
      if (perBeat(r.aF, r.bF, r.bpm, r.bpmEnd) < perBeat(r.aF, r.bF, mainB) * need) { r.bpm = mainB; r.bpmEnd = undefined; }
    }
    mergeSteady();
  }

  // 5. Refine each steady section's tempo over its whole length: the tempo
  // whose best-placed grid lands hardest on the hits, per beat. Then a round
  // number: songs are recorded to a click at a whole (or half) BPM, and in
  // 6/8 the eighths are a whole number. The fit is flat across a few tenths
  // (130.1 vs 130 can't be told apart over a minute), so the round number is
  // taken whenever its grid stays on the hits about as well.
  const compound = subdivOf(meter.sig) > 1;
  for (const r of raw) {
    if (r.bpmEnd !== undefined || r.bF - r.aF < Math.round(10 / hopSec)) continue;
    const score = (bpm: number) => {
      const ph = bestPhase(place, hopSec, r.aF, r.bF, bpm);
      const xs = gridFrames(r.aF + ph, r.bF, hopSec, bpm);
      return xs.length ? xs.reduce((a, x) => a + fluxAt(place, x), 0) / xs.length : 0;
    };
    const scan = (lo: number, hi: number, step: number) => {
      const rows: { bpm: number; v: number }[] = [];
      for (let bpm = lo; bpm <= hi + 1e-9; bpm += step) rows.push({ bpm, v: score(bpm) });
      return rows;
    };
    const coarse = scan(r.bpm * 0.97, r.bpm * 1.03, 0.1);
    const c = coarse.reduce((a, b) => (b.v > a.v ? b : a)).bpm;
    const fine = scan(c - 0.15, c + 0.15, 0.01);
    const top = Math.max(...fine.map(f => f.v));
    // The middle of the near-best band, not its noisy peak.
    const band = fine.filter(f => f.v >= top * 0.995);
    const mid = band.length ? (band[0].bpm + band[band.length - 1].bpm) / 2 : c;
    const spanSec = (r.bF - r.aF) * hopSec;
    const ok = (cand: number) => {
      if (!(cand > 0)) return false;
      const driftSec = spanSec * Math.abs(cand - mid) / mid;   // how far its grid ends up from the fitted one
      return driftSec < 0.035 || score(cand) >= top * 0.985;
    };
    const cands = compound
      ? [Math.round(mid * 3) / 3]
      : [Math.round(mid), Math.round(mid * 2) / 2];
    // The published number when its grid holds up here.
    if (useHint && Math.abs(mid - hint!.bpm) <= hint!.bpm * 0.01 && ok(hint!.bpm)) cands.unshift(hint!.bpm);
    r.bpm = cands.find(ok) ?? mid;
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i].bpmEnd === undefined) continue;
    if (raw[i - 1]) raw[i].bpm = raw[i - 1].bpm;
    if (raw[i + 1] && raw[i + 1].bpmEnd === undefined) raw[i].bpmEnd = raw[i + 1].bpm;
  }

  // Line each section's first beat up with the hits, carrying the grid on
  // from the section before so beats never jump at a boundary.
  const sections: TempoSection[] = [];
  let carry: number | null = null;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    let start: number;
    if (carry === null) {
      start = r.aF + bestPhase(place, hopSec, r.aF, r.bF, r.bpm, r.bpmEnd);
    } else {
      // Carry on from the section before, corrected by up to half a beat
      // (after a sudden tempo change the downbeat can land anywhere).
      const period = 60 / r.bpm / hopSec;
      let best = carry, bestSum = -1;
      for (let d = -period / 2; d <= period / 2; d += 0.25) {
        let s = 0;
        for (const x of gridFrames(carry + d, Math.min(r.bF, carry + d + period * 16), hopSec, r.bpm, r.bpmEnd)) s += fluxAt(place, x);
        if (s > bestSum) { bestSum = s; best = carry + d; }
      }
      start = best;
    }
    sections.push({ startSec: round3(toSec(start)), bpm: round2(r.bpm), ...(r.bpmEnd !== undefined ? { bpmEnd: round2(r.bpmEnd) } : {}) });
    // The next section starts on the first grid beat at or after this one's end.
    const g2 = gridFrames(start, r.bF + 60 / (r.bpmEnd ?? r.bpm) / hopSec, hopSec, r.bpm, r.bpmEnd);
    carry = g2.find(x => x >= r.bF) ?? r.bF;
  }
  // A first beat that lands before the audio we heard starts is pulled forward.
  if (sections[0] && sections[0].startSec < offsetSec) sections[0].startSec = round3(sections[0].startSec + 60 / sections[0].bpm);
  markBars(sections, meter.sig, oc.low, flux, hopSec, toSec, useHint);

  const sharpAvg = sm.reduce((a, w) => a + w.sharp, 0) / sm.length;
  return {
    sections,
    confidence: Math.round(Math.max(0, Math.min(1, (sharpAvg - 1.1) / 0.6)) * 100) / 100,
    heardSec: Math.round(nF * hopSec),
    v: TEMPO_ALGO,
    ...(useHint ? { hinted: true } : {}),
  };
}

/**
 * Sets the time signature on every section and puts bar 1 on the beat
 * where the low end (kick / bass) hits hardest in the bar's pattern.
 */
function markBars(sections: TempoSection[], sig: TimeSig, low: Float64Array, flux: Float64Array, hopSec: number, toSec: (f: number) => number, fixedSig = false): void {
  if (sections.length === 0) return;
  const t0 = toSec(0);
  const beats = beatsFromMap({ sections }, toSec(low.length));
  const firstIdx = Math.max(0, beats.findIndex(b => b >= sections[0].startSec - 0.01));
  // How hard each beat hits: the low end (kick, bass) counts most.
  const near = (a: Float64Array, f: number) => Math.max(a[f - 1] ?? 0, a[f] ?? 0, a[f + 1] ?? 0);
  const mx = (a: Float64Array) => a.reduce((x, y) => Math.max(x, y), 0) || 1;
  const lM = mx(low), fM = mx(flux);
  const acc = beats.map(b => { const f = Math.round((b - t0) / hopSec); return near(low, f) / lM + 0.5 * near(flux, f) / fM; });
  const mean = acc.reduce((a, b) => a + b, 0) / (acc.length || 1);
  // For a bar of `per` beats: the strongest position and how much it stands out.
  const pattern = (per: number) => {
    const sum = new Array(per).fill(0), cnt = new Array(per).fill(0);
    acc.forEach((v, idx) => { const i = (((idx - firstIdx) % per) + per) % per; sum[i] += v; cnt[i]++; });
    const avg = sum.map((v, i) => v / (cnt[i] || 1));
    let best = 0;
    for (let i = 1; i < per; i++) if (avg[i] > avg[best] * 1.15) best = i;
    return { best, lift: avg[best] - mean };
  };
  if (sig === '4/4' && !fixedSig && beats.length >= 24) {
    // Beats in threes stand out clearly more than in twos / fours: 3/4.
    const p3 = pattern(3), p4 = pattern(4), p2 = pattern(2);
    if (p3.lift > 0.08 * mean && p3.lift > 1.6 * Math.max(p4.lift, p2.lift, 0)) sig = '3/4';
  }
  for (const x of sections) x.sig = sig;
  const per = beatsPerBar(sig);
  if (per >= 2) sections[0].downbeat = pattern(per).best;
}

/**
 * Detected maps for separate stretches of one song (e.g. the start and end
 * of a Spotify song Runway heard) joined into one map, in time order.
 */
export function joinMaps(parts: TempoMap[]): TempoMap | null {
  if (parts.length === 0) return null;
  // Each stretch was measured on its own, so one can read the same song at
  // 3/4, 4/3, ½ or ×2 of the others. Line them up with the stretch heard longest.
  const lead = parts.slice().sort((a, b) => (b.heardSec ?? 0) - (a.heardSec ?? 0))[0];
  const ref = mainBpm(lead) ?? lead.sections[0]?.bpm;
  const RATIOS = [1, 3 / 4, 4 / 3, 2 / 3, 3 / 2, 1 / 2, 2];
  const fixed = parts.map(p => {
    if (p === lead || !ref) return p;
    const m = mainBpm(p) ?? p.sections[0]?.bpm;
    if (!m) return p;
    const r = RATIOS.find(x => Math.abs(m / x - ref) <= ref * 0.04);
    return r && r !== 1 ? scaleMap(p, 1 / r) : p;
  });
  const secs = fixed.flatMap(p => p.sections).sort((a, b) => a.startSec - b.startSec);
  if (secs.length === 0) return null;
  const merged: TempoSection[] = [];
  for (const s of secs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.bpmEnd === undefined && s.bpmEnd === undefined && Math.abs(prev.bpm - s.bpm) <= prev.bpm * 0.03) continue;
    merged.push(s);
  }
  const heard = parts.reduce((a, p) => a + (p.heardSec ?? 0), 0);
  const conf = parts.reduce((a, p) => a + (p.confidence ?? 0) * (p.heardSec ?? 1), 0) / Math.max(1, parts.reduce((a, p) => a + (p.heardSec ?? 1), 0));
  return { sections: merged, confidence: Math.round(conf * 100) / 100, heardSec: heard, v: TEMPO_ALGO };
}

function round1(v: number) { return Math.round(v * 10) / 10; }
function round2(v: number) { return Math.round(v * 100) / 100; }
function round3(v: number) { return Math.round(v * 1000) / 1000; }

// ── MultiTracks hint ──────────────────────────────────────────────────
/** MultiTracks' published tempo for a song, as looked up (or the miss). */
export interface MtTempoInfo {
  /** Tempo as MultiTracks lists it (in 6/8 and 12/8: quarter notes). */
  bpm?: number;
  sig?: string;
  url?: string;
  /** Why there's none (no match, no tempo listed). */
  miss?: string;
  /** When it was looked up (ms). */
  at: number;
  /** Where the tempo came from (default MultiTracks). */
  source?: 'multitracks' | 'getsongbpm';
  /** GetSongBPM was asked too (after a MultiTracks miss). */
  triedGsb?: boolean;
}

/** MultiTracks' tempo in Runway's terms: 6/8 and 12/8 count dotted quarters (x 2/3). */
export function mtHint(mt: MtTempoInfo | undefined): { bpm: number; sig: TimeSig } | null {
  if (!mt?.bpm) return null;
  const sig = (TIME_SIGS as string[]).includes(mt.sig ?? '') ? (mt.sig as TimeSig) : '4/4';
  const compound = sig === '6/8' || sig === '12/8';
  return { bpm: Math.round((compound ? mt.bpm * 2 / 3 : mt.bpm) * 1000) / 1000, sig };
}

