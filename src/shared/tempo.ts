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
}

export interface TempoMap {
  sections: TempoSection[];
  /** 0…1: how clearly the beat stood out (detected maps only). */
  confidence?: number;
  /** Seconds of audio the detection heard (detected maps only). */
  heardSec?: number;
  /** Detector version (detected maps only); older saved maps are re-detected. */
  v?: number;
}

/** Bumped when detection changes enough that saved results should be redone. */
export const TEMPO_ALGO = 2;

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
  const newSec: TempoSection = { startSec: at, bpm, ...(inner?.bpmEnd !== undefined ? { bpmEnd: inner.bpmEnd } : {}) };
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
  for (const [mult, wgt] of [[1, 1], [2, 0.6], [4, 0.35]] as const) {
    const lag = period * mult;
    const l0 = Math.floor(lag), fr = lag - l0;
    for (let i = a; i + l0 + 1 < b; i++) {
      s += wgt * flux[i] * (flux[i + l0] * (1 - fr) + flux[i + l0 + 1] * fr);
      n += wgt;
    }
  }
  return n ? s / n : 0;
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

const median = (xs: number[]) => {
  const s = xs.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The tempo map of `samples` (mono, any rate; ~11 kHz is plenty) that start
 * at `offsetSec` in the song. Returns null when there's no clear beat.
 */
export function analyzeTempoMap(samples: Float32Array, rate: number, offsetSec = 0): TempoMap | null {
  const oc = onsetCurve(samples, rate);
  if (!oc) return null;
  const { flux, hopSec, lead } = oc;
  const nF = flux.length;
  // For placing beats (not for the tempo): low-band hits count extra, so the
  // grid sits on the kick / bass rather than on off-beat hi-hats or strums.
  const norm = (a: Float64Array) => { const m = a.reduce((x, y) => Math.max(x, y), 0) || 1; return a.map(v => v / m); };
  const fN = norm(flux), lN = norm(oc.low);
  const place = new Float64Array(nF);
  for (let i = 0; i < nF; i++) place[i] = fN[i] + 2 * lN[i];
  const toSec = (frame: number) => offsetSec + frame * hopSec + lead;

  // 2. Main tempo, gently preferring 70–140 (where worship songs live).
  let main: { bpm: number; score: number } | null = null;
  for (let bpm = 55; bpm <= 190; bpm += 0.5) {
    const sc = combScore(flux, 0, nF, 60 / bpm / hopSec) * Math.exp(-0.5 * Math.pow(Math.log2(bpm / 100) / 0.6, 2));
    if (!main || sc > main.score) main = { bpm, score: sc };
  }
  if (!main || !(main.score > 0)) return null;
  const g = main.bpm;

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
    return { sections: [{ startSec: round3(toSec(Math.max(0, start))), bpm: round1(g) }], confidence: 0.2, heardSec: Math.round(nF * hopSec), v: TEMPO_ALGO };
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
      if (perBeat(r.aF, r.bF, r.bpm, r.bpmEnd) < perBeat(r.aF, r.bF, mainB) * 1.12) { r.bpm = mainB; r.bpmEnd = undefined; }
    }
    mergeSteady();
  }

  // 5. Refine each steady section's tempo over its whole length: the tempo
  // (0.01 BPM steps) whose best-placed grid lands on the most hits.
  for (const r of raw) {
    if (r.bpmEnd !== undefined || r.bF - r.aF < Math.round(10 / hopSec)) continue;
    const fit = (lo: number, hi: number, step: number) => {
      let best = { bpm: r.bpm, sum: -1 };
      for (let bpm = lo; bpm <= hi + 1e-9; bpm += step) {
        const ph = bestPhase(place, hopSec, r.aF, r.bF, bpm);
        let sum = 0;
        for (const x of gridFrames(r.aF + ph, r.bF, hopSec, bpm)) sum += fluxAt(place, x);
        if (sum > best.sum) best = { bpm, sum };
      }
      return best.bpm;
    };
    const c = fit(r.bpm * 0.97, r.bpm * 1.03, 0.1);
    r.bpm = fit(c - 0.15, c + 0.15, 0.01);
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

  const sharpAvg = sm.reduce((a, w) => a + w.sharp, 0) / sm.length;
  return {
    sections,
    confidence: Math.round(Math.max(0, Math.min(1, (sharpAvg - 1.1) / 0.6)) * 100) / 100,
    heardSec: Math.round(nF * hopSec),
    v: TEMPO_ALGO,
  };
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
