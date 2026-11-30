import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SpotifyPlaylistTrack, SpotifyTrackEdit, SpotifyWaveform } from '@shared/types';
import { useAppStore } from '../state/store';
import { formatDuration } from '../lib/format';
import { waveformScanner, useWaveformScan, scanEdgesSec, logSpotifyOperator } from '../lib/spotifyWaveformScan';
import { DragHandle, ServiceLandHandle, formatPreciseTime } from '../views/EditorView';
import { effectiveGuess } from '../lib/keyLearning';
import { fadeShape, FADE_STEP_MS } from '../lib/spotifyTestRun';
import { NoteMapStrip, ZeroCountdown } from './KeyAnalysis';
import { InfoTip } from './InfoTip';
import { EditSuggestions, SuggestionMarkers } from './EditSuggestions';
import { addApplied, stillApplied, suggestEdits, type EditSuggestion } from '../lib/landLearning';
import { BeatAligner, BeatOverlay, BeatToggles, TempoPanel, bpmLabelOf, useBeats, useMetronome, useMtTempo, useSnap, useTempoPrefs } from './TempoTools';
import { mtHint, type TempoMap } from '@shared/tempo';

const HEIGHT = 150;
const ZOOM_MAX_X = 64;
const ZOOM_MAX_Y = 8;
const ZOOM_FACTOR = 1.4;
const COMMIT_MS = 350;   // save a drag shortly after it settles, not on every pixel

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

interface Draft { start: number; end: number; fadeIn: number; fadeOut: number; land: number | null }

function draftOf(edit: SpotifyTrackEdit, dur: number): Draft {
  return {
    start: edit.trimStartSec ?? 0,
    end: edit.trimEndSec ?? dur,
    fadeIn: edit.fadeInSec ?? 0,
    fadeOut: edit.fadeOutSec ?? 0,
    land: edit.landSec ?? null,
  };
}

/**
 * The audio editor, for a Spotify song. Same controls as Editor for your own
 * tracks:
 *   - drag the Start / End handles; Shift+drag a handle to set its fade
 *   - Option-click the waveform to drop the 0:00 (timer end) marker; drag it
 *   - click to play from a spot; Space plays / pauses; Enter plays from Start
 *   - + / − / 0 zoom time, Shift with them zooms height; scroll when zoomed
 * Playback goes through the Spotify app, with the fades heard in the preview.
 * Saves the same Start / End / Fade / 0:00 fields as the boxes below it, so
 * nothing about service timing changes.
 */
const median = (xs: number[]) => { const a = xs.slice().sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

export function SpotifyWaveformView({ track, edit, onChange, full = false, showNotes = false }: {
  track: SpotifyPlaylistTrack;
  edit: SpotifyTrackEdit;
  onChange: (e: SpotifyTrackEdit) => void;
  /** Editor page: the waveform fills the space it's given. */
  full?: boolean;
  /** Show the song's note map under the waveform (same zoom / scroll). */
  showNotes?: boolean;
}) {
  const editRef = useRef(edit);
  editRef.current = edit;
  const dur = track.durationMs / 1000;
  const waveformsOn = useAppStore(s => !!s.config.spotify?.waveforms);
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [wave, setWave] = useState<SpotifyWaveform | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const scan = useWaveformScan();
  const scanningThis = scan.running && scan.total === 1 && scan.uri === track.uri;

  // ── Edits: local while dragging, saved shortly after ──────────────────
  const [d, setD] = useState<Draft>(() => draftOf(edit, dur));
  const committed = useRef(JSON.stringify(draftOf(edit, dur)));
  // The 0:00 that came from a suggestion; a 0:00 anywhere else is a hand mark.
  const autoLand = useRef<number | null>(edit.landAuto ? edit.landSec ?? null : null);
  // Suggestion values used (start / end / 0:00), recorded with the edit.
  const usedSugg = useRef<{ startSec?: number; endSec?: number; landSec?: number }>(edit.suggestApplied ?? {});
  useEffect(() => {
    // Typed in the boxes below (or cleared): follow.
    const incoming = JSON.stringify(draftOf(edit, dur));
    if (incoming !== committed.current) { committed.current = incoming; setD(draftOf(edit, dur)); }
  }, [edit, dur]);
  useEffect(() => {
    const s = JSON.stringify(d);
    if (s === committed.current) return;
    const t = window.setTimeout(() => {
      committed.current = s;
      const r = (v: number) => Math.round(v * 10) / 10;
      // 0:00 to the millisecond: rounding it to 0.1 s moved a mark set on a
      // beat (zoomed in) back off the beat, as if it wouldn't move.
      const rLand = (v: number) => Math.round(v * 1000) / 1000;
      onChange({
        ...edit,
        trimStartSec: d.start > 0.05 ? r(d.start) : undefined,
        trimEndSec: d.end < dur - 0.05 ? r(d.end) : undefined,
        fadeInSec: d.fadeIn > 0.05 ? r(d.fadeIn) : undefined,
        fadeOutSec: d.fadeOut > 0.05 ? r(d.fadeOut) : undefined,
        landSec: d.land !== null ? rLand(d.land) : undefined,
        landAuto: d.land !== null && autoLand.current !== null && Math.abs(d.land - autoLand.current) < 0.05 ? true : undefined,
        suggestApplied: stillApplied(usedSugg.current, {
          startSec: d.start > 0.05 ? r(d.start) : undefined,
          endSec: d.end < dur - 0.05 ? r(d.end) : undefined,
          landSec: d.land !== null ? rLand(d.land) : undefined,
        }) ?? undefined,
      });
    }, COMMIT_MS);
    return () => window.clearTimeout(t);
  }, [d]); // eslint-disable-line react-hooks/exhaustive-deps
  const patch = (p: Partial<Draft>) => setD(cur => ({ ...cur, ...p }));

  // ── Tempo: yours, or what Runway heard ────────────────────────────────
  const tprefs = useTempoPrefs();
  // Older captures only have the ending's tempo: use that until the song is heard again.
  const heardTempo = useMemo(() => wave?.tempo
    ?? (wave?.beats && wave.beats.beats.length > 1 ? { sections: [{ startSec: wave.beats.beats[0], bpm: wave.beats.bpm }], confidence: wave.beats.confidence } : null),
  [wave?.tempo, wave?.beats]);
  // MultiTracks' published tempo: looked up once (in the full editor),
  // saved with the song's edits, and handed to the detector as a hint.
  useMtTempo(edit.mtTempo, full && track.title ? { artist: track.artist, title: track.title, durSec: dur } : null,
    mt => onChange({ ...editRef.current, mtTempo: mt }));
  // While dragging the beat lines into place, they follow the drag.
  const [alignPreview, setAlignPreview] = useState<TempoMap | null>(null);
  const tempoMap = alignPreview ?? edit.tempoMap ?? heardTempo;
  const { beats, nums, subs } = useBeats(tempoMap, dur);
  const snapLand = useSnap(beats, nums);
  // What the suggested 0:00 lands on: bars or beats, per the Snap setting.
  const snapGrid = useMemo(() => (tprefs.snapMode === 'off' ? null : tprefs.snapMode === 'bar' ? beats.filter((_, i) => nums[i] === 0) : beats), [tprefs.snapMode, beats, nums]);

  // Silence trims and a learned 0:00 for values not set yet (suggestions only).
  const landLearnedAt = useAppStore(st => st.config.landLearning?.at);
  const suggestion = useMemo(() => {
    if (!wave) return null;
    const sg = suggestEdits({ binSec: wave.binSec, peaks: wave.peaks, beats: wave.beats }, dur, {
      startSec: d.start > 0.05 ? d.start : undefined,
      endSec: d.end < dur - 0.05 ? d.end : undefined,
      landSec: d.land ?? undefined,
    }, snapGrid && snapGrid.length ? { beats: snapGrid } : undefined);
    return sg.startSec !== undefined || sg.endSec !== undefined || sg.landSec !== undefined ? sg : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wave, d.start, d.end, d.land, dur, landLearnedAt, snapGrid]);

  // ── Zoom ──────────────────────────────────────────────────────────────
  const [zoomX, setZoomX] = useState(1);
  const [scrollX, setScrollX] = useState(0);   // 0 … zoomX − 1
  const [zoomY, setZoomY] = useState(1);

  // ── Spotify playhead (polled, smoothed between polls) ─────────────────
  const [ph, setPh] = useState<{ pos: number; at: number; playing: boolean } | null>(null);
  const [now, setNow] = useState(Date.now());
  const preview = useRef<{ origVol: number; lastVol: number; sentAt: number } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // Why a preview might be silent: the Mac muted (e.g. left muted after a
  // waveform scan) or Spotify's own volume at 0. Checked every few seconds.
  const [silent, setSilent] = useState<{ macMuted: boolean; macVol: number; spVol: number | null }>({ macMuted: false, macVol: 100, spVol: null });
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const m = await window.runway.spotify.player({ op: 'macOutput' });
        const s = await window.runway.spotify.player({ op: 'state' });
        if (alive) setSilent({ macMuted: !!m.macMuted, macVol: m.macVolume ?? 100, spVol: s.ok ? (s.volume ?? null) : null });
      } catch { /* ignore */ }
    };
    void check();
    const t = window.setInterval(() => void check(), 3000);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  const clock = useRef<{ offs: number[]; out: number; playing: boolean }>({ offs: [], out: 0, playing: false });
  useEffect(() => {
    clock.current = { offs: [], out: 0, playing: false };
    let alive = true;
    let lastWave = 0;
    const tick = async () => {
      try {
        const sentAt = Date.now();
        const st = await window.runway.spotify.player({ op: 'state' });
        if (!alive) return;
        const onThis = st.ok && st.trackUri === track.uri && st.positionSec !== undefined;
        // Spotify read its position somewhere during the call: the middle
        // is the best guess (stamping it at the end made the click late).
        const at = (sentAt + Date.now()) / 2;
        const playing = st.playerState === 'playing';
        // Spotify's playhead readings wobble by tens of ms. Keep the gap
        // between song time and the clock from the last ~15 readings and use
        // their median: steady from reading to reading, so the click is too.
        // A real jump (seek, pause, new song) starts over.
        const c = clock.current;
        if (!onThis) { c.offs = []; c.out = 0; setPh(null); }
        else {
          const off = st.positionSec! - at / 1000;
          const med = c.offs.length ? median(c.offs) : null;
          if (!playing || !c.playing || med === null) { c.offs = [off]; c.out = 0; }
          else if (Math.abs(off - med) < 0.3) { c.offs = [...c.offs.slice(-14), off]; c.out = 0; }
          else if (++c.out >= 2) { c.offs = [off]; c.out = 0; }   // two in a row far off: it jumped
          c.playing = playing;
          setPh({ pos: at / 1000 + median(c.offs), at, playing });
        }
        if (!onThis && preview.current) void endPreview(false);
        const t = Date.now();
        if (t - lastWave > (onThis && st.playerState === 'playing' ? 1000 : 10_000)) {
          lastWave = t;
          const w = await window.runway.spotify.waveform(track.uri, mtHint(editRef.current.mtTempo));
          if (alive) setWave(w);
        }
      } catch { /* Spotify closed: try again */ }
    };
    void tick();
    const t = window.setInterval(() => void tick(), 300);
    return () => { alive = false; window.clearInterval(t); };
  }, [track.uri]); // eslint-disable-line react-hooks/exhaustive-deps

  // Smooth playhead animation.
  useEffect(() => {
    if (!ph?.playing) return;
    let raf = 0;
    const loop = () => { setNow(Date.now()); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [ph?.playing]);
  const playhead = ph ? Math.min(dur, ph.pos + (ph.playing ? (now - ph.at) / 1000 : 0)) : null;
  // Click on the beat while the song plays (timed from Spotify's playhead).
  const clickCtx = useMemo(() => (tprefs.clickOn ? new AudioContext() : null), [tprefs.clickOn]);
  useEffect(() => () => { void clickCtx?.close(); }, [clickCtx]);
  const phRef = useRef(ph);
  phRef.current = ph;
  useMetronome({
    ctx: clickCtx, playing: !!ph?.playing, beats, nums, subs, on: tprefs.clickOn, volume: tprefs.clickVolume,
    position: () => { const p = phRef.current; return p && p.playing ? p.pos + (Date.now() - p.at) / 1000 : null; },
  });

  // Preview: hear the fades, stop at End (like the audio editor's preview).
  useEffect(() => {
    const p = preview.current;
    if (!p || playhead === null || !ph?.playing) return;
    if (playhead >= d.end - 0.05) { void endPreview(true); return; }
    let g = 1;
    // Same eased curve as the real runway's fades.
    if (playhead >= d.start && d.fadeIn > 0) g = Math.min(g, fadeShape((playhead - d.start) / d.fadeIn));
    if (d.fadeOut > 0) g = Math.min(g, fadeShape((d.end - playhead) / d.fadeOut));
    const vol = Math.round(p.origVol * g);
    const now = Date.now();
    if (vol !== p.lastVol && now - p.sentAt >= FADE_STEP_MS) {
      p.lastVol = vol;
      p.sentAt = now;
      void window.runway.spotify.player({ op: 'volume', volume: vol });
    }
  }, [now, ph]); // eslint-disable-line react-hooks/exhaustive-deps

  const endPreview = async (pause: boolean) => {
    const p = preview.current;
    if (!p) return;
    preview.current = null;
    setPreviewing(false);
    if (pause) await window.runway.spotify.player({ op: 'pause' });
    await window.runway.spotify.player({ op: 'volume', volume: p.origVol });
  };
  // Leaving the editor mid-preview puts Spotify's volume back.
  useEffect(() => () => { void endPreview(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const playFrom = async (sec: number) => {
    logSpotifyOperator('editor preview', { title: track.title, fromSec: Math.round(sec * 10) / 10 });
    setNote(null);
    let st = await window.runway.spotify.player({ op: 'state' });
    if (!preview.current) {
      const v = st.ok && st.volume !== undefined && st.volume >= 10 ? st.volume : 70;
      preview.current = { origVol: v, lastVol: v, sentAt: 0 };
    }
    setPreviewing(true);
    if (!(st.ok && st.trackUri === track.uri)) {
      const r = await window.runway.spotify.player({ op: 'play', uri: track.uri });
      if (!r.ok) { setNote(r.reason ?? 'Couldn’t play in Spotify.'); void endPreview(false); return; }
      if (!r.wasFrontmost) window.setTimeout(() => { void window.runway.spotify.player({ op: 'background' }); }, 800);
      const t0 = Date.now();
      while (Date.now() - t0 < 4000) {
        st = await window.runway.spotify.player({ op: 'state' });
        if (st.ok && st.trackUri === track.uri && st.playerState === 'playing') break;
        await sleep(100);
      }
    } else if (st.playerState !== 'playing') {
      await window.runway.spotify.player({ op: 'resume' });
    }
    await window.runway.spotify.player({ op: 'seek', positionSec: Math.max(0, sec) });
    setPh({ pos: sec, at: Date.now(), playing: true });
  };
  const pause = async () => {
    await window.runway.spotify.player({ op: 'pause' });
    await endPreview(false);
    setPh(p => (p ? { pos: p.pos + (p.playing ? (Date.now() - p.at) / 1000 : 0), at: Date.now(), playing: false } : p));
  };
  const isPlaying = !!ph?.playing;
  const togglePlay = () => {
    if (isPlaying) void pause();
    else void playFrom(playhead !== null && playhead >= d.start && playhead < d.end ? playhead : d.start);
  };

  // ── Keys: same as the audio editor ────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'SELECT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'BUTTON')) return;
      const k = e.key;
      if (k === '=' || k === '+' || k === '-' || k === '_' || k === '0') {
        e.preventDefault();
        const plus = k === '=' || k === '+';
        const minus = k === '-' || k === '_';
        if (e.shiftKey) {
          if (plus) setZoomY(z => Math.min(ZOOM_MAX_Y, +(z * ZOOM_FACTOR).toFixed(3)));
          else if (minus) setZoomY(z => Math.max(0.25, +(z / ZOOM_FACTOR).toFixed(3)));
          else setZoomY(1);
        } else if (plus) zoomTo(Math.min(ZOOM_MAX_X, +(zoomX * ZOOM_FACTOR).toFixed(3)));
        else if (minus) zoomTo(Math.max(1, +(zoomX / ZOOM_FACTOR).toFixed(3)));
        else { setZoomX(1); setScrollX(0); }
        return;
      }
      if (e.code === 'Space' || k === ' ') { e.preventDefault(); togglePlay(); return; }
      if (k === 'Enter') { e.preventDefault(); void playFrom(d.start); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const zoomTo = (next: number) => {
    setZoomX(next);
    if (next <= 1) { setScrollX(0); return; }
    const focus = (playhead ?? d.start) / dur;
    const vis = 1 / next;
    setScrollX(Math.max(0, Math.min(next - 1, (focus - vis / 2) * next)));
  };

  // ── Geometry (same mapping as the audio editor) ───────────────────────
  const secToPct = (sec: number) => ((sec / dur) * zoomX - scrollX) * 100;
  const applySuggestion = (p: EditSuggestion) => {
    if (p.landSec !== undefined) autoLand.current = p.landSec;
    usedSugg.current = addApplied(usedSugg.current, p);
    patch({
      ...(p.startSec !== undefined ? { start: p.startSec } : {}),
      ...(p.endSec !== undefined ? { end: p.endSec } : {}),
      ...(p.landSec !== undefined ? { land: p.landSec } : {}),
    });
  };
  const pxToSec = (px: number, w: number) => Math.max(0, Math.min(dur, ((px / w + scrollX) / zoomX) * dur));

  // ── Draw ──────────────────────────────────────────────────────────────
  const [sizeTick, setSizeTick] = useState(0);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSizeTick(t => t + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const c = canvasRef.current;
    const box = containerRef.current;
    if (!c || !box) return;
    const w = box.clientWidth, h = full ? Math.max(80, box.clientHeight) : HEIGHT;
    const dpr = window.devicePixelRatio || 1;
    c.width = w * dpr; c.height = h * dpr;
    const g = c.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const mid = h / 2;
    const x = (sec: number) => (secToPct(sec) / 100) * w;

    let maxPeak = 0;
    if (wave) for (const v of wave.peaks) if (v > maxPeak) maxPeak = v;
    const norm = maxPeak > 0 ? 1 / maxPeak : 1;
    const amp = (h / 2 - 4) * zoomY;
    for (let px = 0; px < w; px++) {
      const s0 = pxToSec(px, w), s1 = pxToSec(px + 1, w);
      let v = -1;
      if (wave) {
        const i0 = Math.floor(s0 / wave.binSec), i1 = Math.max(i0, Math.floor(s1 / wave.binSec));
        for (let i = i0; i <= i1 && i < wave.peaks.length; i++) v = Math.max(v, wave.peaks[i]);
      }
      const inside = s1 >= d.start && s0 <= d.end;
      if (v < 0) {
        g.fillStyle = 'rgba(255,255,255,0.12)';
        g.fillRect(px, mid - 0.5, 1, 1);
        continue;
      }
      const hh = Math.min(h / 2, Math.max(0.5, v * norm * amp));
      g.fillStyle = inside ? '#007ad1' : 'rgba(255,255,255,0.18)';
      g.fillRect(px, mid - hh, 1, hh * 2);
    }
    // Fade ramps (amber), as in the audio editor.
    g.strokeStyle = 'rgba(245, 158, 11, 0.7)';
    g.lineWidth = 1.5;
    if (d.fadeIn > 0) { g.beginPath(); g.moveTo(x(d.start), h - 1); g.lineTo(x(d.start + d.fadeIn), 1); g.stroke(); }
    if (d.fadeOut > 0) { g.beginPath(); g.moveTo(x(d.end - d.fadeOut), 1); g.lineTo(x(d.end), h - 1); g.stroke(); }
    g.fillStyle = '#007ad1';
    g.fillRect(x(d.start) - 1, 0, 2, h);
    g.fillRect(x(d.end) - 1, 0, 2, h);
  }, [wave, d, zoomX, zoomY, scrollX, sizeTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const coverage = wave?.coverage ?? 0;
  const heardKey = effectiveGuess(wave?.key);
  // What a scan aims for: the first and last 30 s (quick) or the whole song.
  const scanTarget = (() => {
    const e = scanEdgesSec();
    if (!wave || !e) return coverage;
    const n = wave.peaks.length, k = Math.ceil(e / wave.binSec);
    let heard = 0, total = 0;
    for (let i = 0; i < n; i++) { if (i >= k && i < n - k) continue; total++; if (wave.peaks[i] >= 0) heard++; }
    return total ? heard / total : 0;
  })();
  const trimLen = Math.max(0, d.end - d.start);
  return (
    <div style={full ? { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } : { marginBottom: 12 }}>
      <div className="pp-actions" style={{ marginBottom: 6 }}>
        <button className="btn-primary" onClick={togglePlay} style={{ minWidth: 120 }}>
          {isPlaying ? '◼ Stop' : '▶ Preview'}
        </button>
        {d.land === null ? (
          <button
            className="btn-secondary"
            onClick={() => patch({ land: playhead !== null && playhead >= d.start && playhead <= d.end ? snapLand(playhead) : d.end })}
            title="Mark where the countdown hits 0:00. Or Option-click the waveform."
          >
            + 0:00 marker
          </button>
        ) : (
          <button className="btn-secondary" onClick={() => patch({ land: null })} title="Remove the 0:00 marker">✕ Clear 0:00 marker</button>
        )}
        <div className="editor-zoom-group">
          <span className="editor-zoom-label">Time</span>
          <button className="editor-zoom-btn" onClick={() => zoomTo(Math.max(1, +(zoomX / ZOOM_FACTOR).toFixed(3)))} title="Zoom out (-)">−</button>
          <span className="editor-zoom-value">{zoomX.toFixed(1)}×</span>
          <button className="editor-zoom-btn" onClick={() => zoomTo(Math.min(ZOOM_MAX_X, +(zoomX * ZOOM_FACTOR).toFixed(3)))} title="Zoom in (+)">+</button>
          <button className="editor-zoom-btn" onClick={() => { setZoomX(1); setScrollX(0); }} title="Reset (0)">⟲</button>
        </div>
        <div className="editor-zoom-group">
          <span className="editor-zoom-label">Amp</span>
          <button className="editor-zoom-btn" onClick={() => setZoomY(z => Math.max(0.25, +(z / ZOOM_FACTOR).toFixed(3)))} title="Height zoom out (Shift+-)">−</button>
          <span className="editor-zoom-value">{zoomY.toFixed(1)}×</span>
          <button className="editor-zoom-btn" onClick={() => setZoomY(z => Math.min(ZOOM_MAX_Y, +(z * ZOOM_FACTOR).toFixed(3)))} title="Height zoom in (Shift++)">+</button>
          <button className="editor-zoom-btn" onClick={() => setZoomY(1)} title="Reset (Shift+0)">⟲</button>
        </div>
        {waveformsOn && (scanningThis
          ? <button className="btn-secondary tt-push" onClick={() => waveformScanner.stop()}>Stop scan</button>
          : <button
              className="btn-secondary tt-push"
              disabled={scan.running}
              onClick={() => void waveformScanner.start([track], { force: true })}
              title={scan.running ? 'Another scan is running' : 'Plays this song start to finish to draw its waveform. You can mute your Mac.'}
            >
              {scanTarget >= 0.95 ? 'Re-scan this song' : 'Scan this song'}
            </button>)}
        {waveformsOn && !scanningThis && full && (
          <ScanMore
            disabled={scan.running}
            onPick={forSec => {
              // The longest stretch not heard yet (else from a third of the way in).
              let from = dur * 0.3;
              const peaks = wave?.peaks ?? [];
              const bin = wave?.binSec ?? 0.1;
              let bestLen = 0, runStart = -1;
              for (let i = 0; i <= peaks.length; i++) {
                if (i < peaks.length && peaks[i] < 0) { if (runStart < 0) runStart = i; continue; }
                if (runStart >= 0) { const len = i - runStart; if (len > bestLen) { bestLen = len; from = runStart * bin; } runStart = -1; }
              }
              if (bestLen * bin < 5) from = dur * 0.3;
              if (forSec === 'all') { from = 0; forSec = dur; }
              from = Math.max(0, Math.min(dur - 10, from - 1));
              void waveformScanner.start([track], { force: true, more: { fromSec: from, forSec } });
            }}
          />
        )}
      </div>
      {full && <div className="tt-toolrow"><BeatToggles bpmLabel={bpmLabelOf(tempoMap, dur)} /></div>}

      {(silent.macMuted || silent.macVol === 0) && (
        <div className="pp-actions" style={{ marginBottom: 6 }}>
          <span className="pp-status err">Your Mac’s sound is {silent.macMuted ? 'muted' : 'turned all the way down'}, so you won’t hear the preview.</span>
          <button className="btn-secondary" onClick={() => void window.runway.spotify.player({ op: 'macUnmute' }).then(() => setSilent(x => ({ ...x, macMuted: false })))}>Unmute Mac</button>
        </div>
      )}
      {!previewing && silent.spVol === 0 && (
        <div className="pp-actions" style={{ marginBottom: 6 }}>
          <span className="pp-status err">Spotify’s own volume is at 0.</span>
          <button className="btn-secondary" onClick={() => void window.runway.spotify.player({ op: 'volume', volume: 70 }).then(() => setSilent(x => ({ ...x, spVol: 70 })))}>Turn Spotify up</button>
        </div>
      )}
      <div
        ref={containerRef}
        className="editor-canvas-frame"
        style={full ? { flex: 1, minHeight: 120 } : { height: HEIGHT, flex: 'none' }}
        onClick={e => {
          const t = e.target as HTMLElement;
          if (t.closest('.editor-handle') || t.closest('.editor-marker')) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const sec = pxToSec(e.clientX - rect.left, rect.width);
          if (e.altKey) { patch({ land: Math.max(d.start, Math.min(d.end, snapLand(sec))) }); return; }
          void playFrom(sec);
        }}
        onWheel={e => {
          if (zoomX <= 1) return;
          const delta = (e.deltaX !== 0 ? e.deltaX : e.deltaY) / 800;
          setScrollX(prev => Math.max(0, Math.min(zoomX - 1, prev + delta * zoomX)));
        }}
      >
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />
        <BeatOverlay map={tempoMap} beats={beats} secToPct={secToPct} show={tprefs.showBeats} />
        <BeatAligner
          map={tempoMap} durSec={dur} pxToSec={pxToSec} secToPct={secToPct}
          onPreview={setAlignPreview}
          onCommit={m => onChange({ ...editRef.current, tempoMap: m })}
        />
        <DragHandle
          side="left"
          pct={secToPct(d.start)}
          container={containerRef}
          pxToSec={pxToSec}
          trimStart={d.start}
          trimEnd={d.end}
          fadeSec={d.fadeIn}
          onTrimChange={v => patch({ start: Math.max(0, Math.min(d.end - 0.1, v)) })}
          onFadeChange={v => patch({ fadeIn: Math.max(0, Math.min(20, v)) })}
          label={formatDuration(d.start)}
        />
        <DragHandle
          side="right"
          pct={secToPct(d.end)}
          container={containerRef}
          pxToSec={pxToSec}
          trimStart={d.start}
          trimEnd={d.end}
          fadeSec={d.fadeOut}
          onTrimChange={v => patch({ end: Math.max(d.start + 0.1, Math.min(dur, v)) })}
          onFadeChange={v => patch({ fadeOut: Math.max(0, Math.min(20, v)) })}
          label={formatDuration(d.end)}
        />
        {suggestion && full && <SuggestionMarkers s={suggestion} secToPct={secToPct} onUse={applySuggestion} />}
        {d.land !== null && (
          <ServiceLandHandle
            pct={secToPct(d.land)}
            container={containerRef}
            pxToSec={pxToSec}
            trimStart={d.start}
            trimEnd={d.end}
            onChange={v => patch({ land: Math.max(d.start, Math.min(d.end, snapLand(v))) })}
            label={formatDuration(d.land)}
          />
        )}
        {playhead !== null && (
          <div className={`editor-playhead ${isPlaying ? 'playing' : ''}`} style={{ left: `${secToPct(playhead)}%` }}>
            <div className="editor-playhead-triangle" />
          </div>
        )}
        {isPlaying && playhead !== null && (
          <div className="editor-timecode">
            {formatPreciseTime(Math.max(0, playhead - d.start))} / {formatPreciseTime(trimLen)}
          </div>
        )}
        {playhead !== null && (isPlaying || previewing) && (
          <ZeroCountdown playheadSec={playhead} zeroSec={d.land ?? d.end} hasMarker={d.land !== null} />
        )}
        {(!wave || coverage === 0) && (
          <div className="editor-empty" style={{ pointerEvents: 'none' }}>
            {!waveformsOn ? 'Turn on Settings › Spotify › Draw waveforms to see this song’s shape'
              : 'No waveform yet: play the song through, or Scan this song'}
          </div>
        )}
      </div>

      {showNotes && (
        <div style={{ marginTop: 6, flex: 'none' }}>
          <NoteMapStrip noteMap={wave?.key?.noteMap} durSec={dur} zoomX={zoomX} scrollX={scrollX} height={full ? 130 : 90} highlightKey={heardKey?.key} />
        </div>
      )}
      {full && stillApplied(edit.suggestApplied, { startSec: edit.trimStartSec, endSec: edit.trimEndSec, landSec: edit.landSec }) && (
        <div className="edit-suggestions">
          <span className="edit-suggestions-label">This song has suggested edits applied.</span>
          <button
            type="button"
            className="btn-secondary"
            title="Put back the Start / End / 0:00 that came from suggestions (anything you changed by hand stays)"
            onClick={() => {
              const live = stillApplied(edit.suggestApplied, { startSec: edit.trimStartSec, endSec: edit.trimEndSec, landSec: edit.landSec });
              usedSugg.current = {};
              if (live?.landSec !== undefined) autoLand.current = null;
              patch({
                ...(live?.startSec !== undefined ? { start: 0 } : {}),
                ...(live?.endSec !== undefined ? { end: dur } : {}),
                ...(live?.landSec !== undefined ? { land: null } : {}),
              });
            }}
          >
            Remove suggested edits
          </button>
        </div>
      )}
      {full && (
        <TempoPanel
          durSec={dur}
          detected={heardTempo}
          value={edit.tempoMap}
          onChange={m => onChange({ ...edit, tempoMap: m })}
          playheadSec={playhead}
          analyzing={false}
          mt={edit.mtTempo}
          mtMatched={!!heardTempo?.hinted}
        />
      )}
      {suggestion && full && (
        <EditSuggestions
          s={suggestion}
          onUse={applySuggestion}
        />
      )}
      <div className="settings-field-sub" style={{ display: 'flex', gap: 12, marginTop: 6, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center' }}>
          Shortcuts
          <InfoTip>Drag Start / End. Shift+drag for fades. Option-click for 0:00. Click to play from there. Space play/stop, Enter from Start, + / − zoom.</InfoTip>
        </span>
        <span style={{ marginLeft: 'auto' }}>
          Trim length · {formatDuration(trimLen)}{trimLen < dur - 0.05 ? ` / original ${formatDuration(dur)}` : ''}
          {scanningThis ? ' · scanning…' : coverage > 0 && coverage < 0.95 ? ` · waveform ${Math.round(coverage * 100)}% heard` : ''}
          {previewing ? ' · preview plays your fades' : ''}
          {heardKey ? ` · Runway heard ${heardKey.key}${heardKey.endKey ? `, ends in ${heardKey.endKey}` : ''} (${Math.round(heardKey.confidence * 100)}% sure)` : ''}
        </span>
      </div>
      {note && <div className="pp-status err">{note}</div>}
    </div>
  );
}

/** "Scan more ▾": hear more of the song so the tempo (and key) get better. */
function ScanMore({ disabled, onPick }: { disabled: boolean; onPick: (forSec: number | 'all') => void }) {
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [open]);
  const opts: Array<[string, number | 'all']> = [['30 more seconds', 30], ['1 more minute', 60], ['2 more minutes', 120], ['The whole song', 'all']];
  return (
    <div className="scan-more">
      <button
        className="btn-secondary" disabled={disabled}
        onClick={e => { e.stopPropagation(); setOpen(o => !o); }}
        title="Play more of the song (a part Runway hasn't heard yet) so it can work out the tempo and key better. You can mute your Mac."
      >Scan more ▾</button>
      {open && (
        <div className="scan-more-menu" onClick={e => e.stopPropagation()}>
          {opts.map(([label, v]) => (
            <button key={label} type="button" onClick={() => { setOpen(false); onPick(v); }}>{label}</button>
          ))}
        </div>
      )}
    </div>
  );
}
