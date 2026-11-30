import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAppStore } from '../state/store';
import { formatDuration } from '../lib/format';
import {
  BPM_MAX, BPM_MIN, TIME_SIGS, beatsFromMap, mtHint, nearestBeat, type MtTempoInfo, beatsPerBar, bpmAt, clampBpm, mainBpm, scaleMap, sigAt, splitAt, subdivOf, tapTempo,
  type TempoMap, type TempoSection, type TimeSig,
} from '@shared/tempo';

/**
 * Editor tempo tools, shared by the editor for your own songs and the one
 * for Spotify songs:
 *   - BeatToggles: Beats / Snap to beat / Click switches (+ click volume)
 *   - BeatOverlay: the beat bars drawn over the waveform
 *   - TempoPanel: the tempo row (BPM box, slider, ½ ×2, Tap, nudge, Reset)
 *     and the tempo changes as chips
 *   - useMetronome: a click on every beat while the preview plays
 * Display and editing only: a tempo never moves a song's Start / End / 0:00
 * by itself. It's used to draw beats, to put a suggested 0:00 on a beat and
 * to snap 0:00 marks set by hand.
 */

// ── Preferences (Beats / Snap / Click), kept in config.ui ──────────────────
export function useTempoPrefs() {
  const ui = useAppStore(s => s.config.ui);
  const updateConfig = useAppStore(s => s.updateConfig);
  const set = (patch: Partial<NonNullable<typeof ui>>) => updateConfig({ ui: { ...useAppStore.getState().config.ui, ...patch } });
  return {
    showBeats: ui?.showBeats ?? true,
    snapMode: (ui?.snapMode ?? (ui?.snapToBeat === false ? 'off' : 'beat')) as 'off' | 'beat' | 'bar',
    clickOn: ui?.clickOn ?? false,
    clickVolume: ui?.clickVolume ?? 0.6,
    beatLines: ui?.beatLines ?? 0.3,
    set,
  };
}

function Switch({ on, label, extra, onClick, title }: { on: boolean; label: string; extra?: React.ReactNode; onClick: () => void; title: string }) {
  return (
    <button type="button" className={`tt-switch ${on ? 'on' : ''}`} onClick={onClick} title={title} aria-pressed={on}>
      <span className="tt-switch-track" aria-hidden><span className="tt-switch-thumb" /></span>
      {label}{extra}
    </button>
  );
}

// Shift held anywhere: snapping is skipped while it's down.
let shiftHeld = false;
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', e => { if (e.key === 'Shift') shiftHeld = true; });
  window.addEventListener('keyup', e => { if (e.key === 'Shift') shiftHeld = false; });
  window.addEventListener('blur', () => { shiftHeld = false; });
}

/** Snaps a 0:00 time to the nearest beat or bar, per the Snap setting (Shift held: no snap). */
export function useSnap(beats: number[], nums: number[]): (sec: number) => number {
  const { snapMode } = useTempoPrefs();
  const bars = useMemo(() => beats.filter((_, i) => nums[i] === 0), [beats, nums]);
  return (sec: number) => {
    if (snapMode === 'off' || shiftHeld || beats.length === 0) return sec;
    if (snapMode === 'bar' && bars.length) return nearestBeat(bars, sec);
    return nearestBeat(beats, sec);
  };
}

export function BeatToggles({ bpmLabel }: { bpmLabel: string | null }) {
  const p = useTempoPrefs();
  const [gear, setGear] = useState(false);
  useEffect(() => {
    if (!gear) return;
    const close = () => setGear(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [gear]);
  return (
    <div className="tt-toggles">
      <div className="tt-pill">
        <Switch
          on={p.showBeats} label="Beats" onClick={() => p.set({ showBeats: !p.showBeats })}
          title={p.showBeats ? 'Hide the beat lines' : 'Show a line on every beat (zoom in to see them all)'}
          extra={bpmLabel ? <span className="tt-switch-val">{bpmLabel}</span> : null}
        />
        <button
          type="button" className={`tt-gear ${gear ? 'on' : ''}`} aria-label="Beat line settings" title="Beat line settings"
          onClick={e => { e.stopPropagation(); setGear(g => !g); }}
        >⚙</button>
        {gear && (
          <div className="tt-pop" onClick={e => e.stopPropagation()}>
            <label className="tt-pop-row">
              <span>Line brightness</span>
              <input
                type="range" min={0.05} max={1} step={0.05} value={p.beatLines}
                onChange={e => p.set({ beatLines: Number(e.target.value) })}
                aria-label="Beat line brightness"
              />
              <span className="tt-vol-val">{Math.round(p.beatLines * 100)}%</span>
            </label>
          </div>
        )}
      </div>
      <div className="tt-snap" role="radiogroup" aria-label="Snap 0:00" title="Where a 0:00 mark lands when you place or drag it. Hold Shift to place it freely.">
        <span className="tt-snap-lbl">Snap</span>
        {(['off', 'beat', 'bar'] as const).map(m => (
          <button
            key={m} type="button" role="radio" aria-checked={p.snapMode === m}
            className={`tt-seg-btn ${p.snapMode === m ? 'on' : ''}`}
            onClick={() => p.set({ snapMode: m })}
          >{m === 'off' ? 'Off' : m === 'beat' ? 'Beat' : 'Bar'}</button>
        ))}
      </div>
      <div className="tt-pill">
        <Switch
          on={p.clickOn} label="Click" onClick={() => p.set({ clickOn: !p.clickOn })}
          title={p.clickOn ? 'Turn the click off' : 'A click on every beat while the preview plays'}
        />
        {p.clickOn && (
          <label className="tt-vol-inline" title="Click volume">
            <input
              type="range" min={0} max={1} step={0.05} value={p.clickVolume}
              onChange={e => p.set({ clickVolume: Number(e.target.value) })}
              aria-label="Click volume"
            />
          </label>
        )}
      </div>
    </div>
  );
}

// ── MultiTracks tempo, looked up once per song ─────────────────────────────
const mtAsked = new Set<string>();
/**
 * Looks up MultiTracks' tempo / time signature for a song once and hands it
 * to `save` (a miss is saved too, and asked again after two weeks).
 */
export function useMtTempo(current: MtTempoInfo | undefined, q: { artist: string; title: string; durSec?: number } | null, save: (mt: MtTempoInfo) => void) {
  const saveRef = useRef(save);
  saveRef.current = save;
  const gsbKey = useAppStore(s => s.config.getsongbpm?.apiKey?.trim() ?? '');
  const key = q ? `${q.artist}|${q.title}|${gsbKey ? 'g' : ''}` : '';
  useEffect(() => {
    if (!q || !q.title || mtAsked.has(key)) return;
    const fresh = current && Date.now() - current.at < 14 * 86400_000;
    // Have a tempo, or a recent miss (GetSongBPM asked too, or no key for it).
    if (current?.bpm || (fresh && (current?.triedGsb || !gsbKey))) return;
    mtAsked.add(key);
    void (async () => {
      // MultiTracks first; a recent MultiTracks miss isn't asked again.
      let miss = current?.miss;
      if (!fresh) {
        const r = await window.runway.files.multitracksTempo(q.artist, q.title, q.durSec);
        if (r.bpm) { saveRef.current({ bpm: r.bpm, sig: r.sig, url: r.url, at: Date.now(), source: 'multitracks' }); return; }
        miss = r.reason ?? 'No MultiTracks match';
      }
      // Not on MultiTracks: GetSongBPM, when there's a key for it.
      if (gsbKey) {
        const g = await window.runway.files.getsongbpmLookup(q.artist, q.title, gsbKey).catch(() => null);
        if (g?.bpm) { saveRef.current({ bpm: g.bpm, sig: g.sig, url: g.url ?? 'https://getsongbpm.com', at: Date.now(), source: 'getsongbpm' }); return; }
      }
      saveRef.current({ miss: miss ?? 'No match', at: Date.now(), triedGsb: !!gsbKey });
    })().catch(() => { mtAsked.delete(key); });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
}

// ── Beat bars over the waveform ─────────────────────────────────────────────
/**
 * Index of each beat within its bar (0 = the "1"). Bars run on across
 * tempo changes; they start again where the time signature changes or a
 * section says where its "1" is (`downbeat`).
 */
export function beatNumbers(map: TempoMap, beats: number[]): number[] {
  const secs = map.sections.slice().sort((a, b) => a.startSec - b.startSec);
  if (secs.length === 0) return beats.map(() => 0);
  let si = 0;
  let per = beatsPerBar(secs[0].sig);
  // Beats counted from the current bar origin (the beat index that is a "1").
  const firstIdx = Math.max(0, beats.findIndex(b => b >= secs[0].startSec - 0.01));
  let origin = firstIdx + (secs[0].downbeat ?? 0);
  let sig = secs[0].sig;
  return beats.map((b, i) => {
    while (si + 1 < secs.length && b >= secs[si + 1].startSec - 0.01) {
      si++;
      const s = secs[si];
      const newSig = s.sig ?? sig;
      if (newSig !== sig || s.downbeat !== undefined) {
        origin = i + (s.downbeat ?? 0);
        per = beatsPerBar(newSig);
      }
      sig = newSig;
    }
    return (((i - origin) % per) + per) % per;
  });
}

export function BeatOverlay({ map, beats, secToPct, show }: {
  map: TempoMap | null;
  beats: number[];
  secToPct: (sec: number) => number;
  show: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(1000);
  useEffect(() => {
    const el = ref.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 1000));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const nums = useMemo(() => (map ? beatNumbers(map, beats) : []), [map, beats]);
  const lineA = useTempoPrefs().beatLines;
  const vars = { ['--down-a' as string]: String(lineA), ['--beat-a' as string]: String(Math.round(lineA * 0.4 * 1000) / 1000) } as React.CSSProperties;
  if (!show || !map || beats.length < 2) return <div ref={ref} className="tt-beats" />;
  // How far apart beats are on screen: too close and only bar lines show; closer still, nothing.
  const px = ((secToPct(beats[Math.min(beats.length - 1, 10)]) - secToPct(beats[0])) / Math.min(beats.length - 1, 10)) * w / 100;
  const everyBeat = px >= 7;
  const bars = px * beatsPerBar(map.sections[0]?.sig) >= 9;
  const lines: React.ReactNode[] = [];
  let bar = 0;
  for (let i = 0; i < beats.length; i++) {
    const down = nums[i] === 0;
    if (down) bar++;
    if (!everyBeat && !(down && bars)) continue;
    const pct = secToPct(beats[i]);
    if (pct < -1 || pct > 101) continue;
    lines.push(
      <div key={i} className={`tt-beat ${down ? 'down' : ''}`} style={{ left: `${pct}%` }}>
        {down && everyBeat && px * beatsPerBar(map.sections[0]?.sig) >= 34 && <span>{bar}</span>}
      </div>,
    );
  }
  // Gradual tempo changes are shaded.
  const sorted = map.sections.slice().sort((a, b) => a.startSec - b.startSec);
  const ramps = sorted.map((s, i) => ({ s, end: sorted[i + 1]?.startSec })).filter(x => x.s.bpmEnd !== undefined);
  return (
    <div ref={ref} className="tt-beats" aria-hidden style={vars}>
      {ramps.map(({ s, end }, i) => {
        const a = secToPct(s.startSec), b = end !== undefined ? secToPct(end) : 100;
        if (b < 0 || a > 100) return null;
        return (
          <div key={`r${i}`} className="tt-ramp" style={{ left: `${Math.max(0, a)}%`, width: `${Math.min(100, b) - Math.max(0, a)}%` }}>
            <span>{s.bpmEnd! < s.bpm ? 'slows' : 'speeds up'} {fmtBpm(s.bpm)} → {fmtBpm(s.bpmEnd!)}</span>
          </div>
        );
      })}
      {lines}
    </div>
  );
}

// ── Tempo row ──────────────────────────────────────────────────────────────
export const fmtBpm = (v: number) => (Math.round(v * 10) / 10).toFixed(1).replace(/\.0$/, '');

const sectionLabel = (s: TempoSection) =>
  (s.bpmEnd === undefined ? `${fmtBpm(s.bpm)} BPM · steady`
  : `${fmtBpm(s.bpm)} → ${fmtBpm(s.bpmEnd)} · ${s.bpmEnd < s.bpm ? 'slows down' : 'speeds up'}`)
  + (s.sig && s.sig !== '4/4' ? ` · ${s.sig}` : '');

export function TempoPanel({ durSec, detected, value, onChange, playheadSec, analyzing, mt, mtMatched }: {
  durSec: number;
  /** What Runway heard (null = nothing yet). */
  detected: TempoMap | null;
  /** The operator's own tempo for this song, if set. */
  value: TempoMap | undefined;
  onChange: (m: TempoMap | undefined) => void;
  playheadSec: number | null;
  analyzing?: boolean;
  /** MultiTracks' published tempo, if looked up. */
  mt?: MtTempoInfo;
  /** Whether what Runway heard agreed with it (and took its number). */
  mtMatched?: boolean;
}) {
  const map = value ?? detected;
  const sections = useMemo(() => (map ? map.sections.slice().sort((a, b) => a.startSec - b.startSec) : []), [map]);
  const [sel, setSel] = useState(0);
  const idx = Math.min(sel, Math.max(0, sections.length - 1));
  const cur = sections[idx];
  const taps = useRef<number[]>([]);
  const [tapNote, setTapNote] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);

  const commit = (next: TempoSection[]) => onChange({ sections: next.map(s => ({ ...s })) });
  const setSection = (patch: Partial<TempoSection>) => {
    if (!cur) return;
    commit(sections.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };
  const setBpm = (v: number) => setSection({ bpm: clampBpm(v) });
  const nudge = (sec: number) => {
    if (!cur) return;
    // Slide this section's grid (and keep later sections where they are).
    setSection({ startSec: Math.max(0, Math.round((cur.startSec + sec) * 1000) / 1000) });
  };
  const onTap = () => {
    const t = performance.now() / 1000;
    taps.current = [...taps.current.filter(x => t - x < 8), t];
    const v = tapTempo(taps.current);
    if (v) { setBpm(v); setTapNote(`Tapped ${fmtBpm(v)}`); }
    else setTapNote(`Keep tapping… (${taps.current.length})`);
  };
  useEffect(() => { setSel(0); setDraft(null); }, [durSec]);

  if (!map || !cur) {
    return (
      <div className="tt-panel">
        <div className="tt-row">
          <span className="tt-label">Tempo</span>
          <span className="tt-empty">{analyzing ? 'Finding the beat…' : 'No tempo yet. Tap along, or type one in.'}</span>
          <button type="button" className="tt-btn" onClick={onTap}>Tap</button>
          <button type="button" className="tt-btn" onClick={() => onChange({ sections: [{ startSec: 0, bpm: 90 }] })}>Set a tempo</button>
          {tapNote && <span className="tt-note">{tapNote}</span>}
        </div>
      </div>
    );
  }
  const period = 60 / cur.bpm;
  const curSig: TimeSig = cur.sig ?? sigAt(map, cur.startSec);
  const oneSig = sections.every(x => (x.sig ?? '4/4') === (sections[0].sig ?? '4/4'));
  const setSig = (sg: TimeSig) => {
    // Into 6/8 or 12/8 from simple time with a fast tempo: that tempo is
    // counting eighths, and a 6/8 beat is three of them.
    const toCompound = subdivOf(sg) > 1 && subdivOf(curSig) === 1 && cur.bpm >= 110;
    const conv = (x: TempoSection): TempoSection => (toCompound
      ? { ...x, bpm: clampBpm(x.bpm / 3), ...(x.bpmEnd !== undefined ? { bpmEnd: clampBpm(x.bpmEnd / 3) } : {}) }
      : x);
    // One signature for the whole song (the usual case): change it everywhere.
    if (oneSig) commit(sections.map((x, i) => ({ ...conv(x), sig: sg, ...(i === 0 ? { downbeat: (x.downbeat ?? 0) % beatsPerBar(sg) } : {}) })));
    else commit(sections.map((x, i) => (i === idx ? { ...conv(x), sig: sg } : x)));
    if (toCompound) setTapNote(`6/8 counts dotted quarters: ${fmtBpm(cur.bpm)} eighths → ${fmtBpm(cur.bpm / 3)} BPM`);
  };
  const shiftBar = (d: number) => {
    const per = beatsPerBar(curSig);
    const beats = beatsFromMap(map, durSec);
    const nums = beatNumbers(map, beats);
    const k = beats.findIndex(b => b >= cur.startSec - 0.01);
    if (k < 0) return;
    // Beats from this section's start to its first "1", moved by one.
    const now = (per - nums[k]) % per;
    setSection({ downbeat: (((now + d) % per) + per) % per });
  };
  const shown = draft ?? fmtBpm(cur.bpm);
  const heard = detected ? mainBpm(detected, durSec) : null;
  const changes = (detected?.sections.length ?? 0) > 1;
  const dSig = detected?.sections[0]?.sig;
  const heardSig = dSig && dSig !== '4/4' ? ` · ${dSig}` : '';
  const yourMain = value ? mainBpm(value, durSec) : null;
  const differs = !!value && heard !== null && yourMain !== null
    && (Math.abs(yourMain - heard) > heard * 0.03 || (value.sections[0]?.sig ?? '4/4') !== (dSig ?? '4/4'));
  const end = sections[idx + 1]?.startSec ?? durSec;
  const part = sections.length > 1 ? `${formatDuration(cur.startSec)}–${formatDuration(end)}` : null;
  const addChange = () => {
    if (playheadSec === null) return;
    const next = splitAt(map, playheadSec, durSec);
    onChange(next);
    const k = next.sections.findIndex(s => Math.abs(s.startSec - playheadSec) < 60 / bpmAt(map, playheadSec, durSec));
    if (k >= 0) setSel(k);
  };
  const locked = !!value?.locked;
  const toggleLock = () => {
    // Locking keeps exactly what's shown, even if Runway found it by itself:
    // it becomes your tempo, and nothing (later listening included) changes it.
    const base = value ?? detected ?? map;
    if (!locked) setAlignMode(false);
    onChange({ sections: base.sections.map(x => ({ ...x })), ...(locked ? {} : { locked: true }) });
  };
  return (
    <div className={`tt-panel ${locked ? 'locked' : ''}`}>
      <div className="tt-main">
      <fieldset className="tt-lockable" disabled={locked}>
        <div className="tt-group">
          <span className="tt-label">Tempo{part ? <em> · {part}</em> : null}</span>
          <div className="tt-ctrl">
            <button type="button" className="tt-btn sq" onClick={e => setBpm(cur.bpm - (e.shiftKey ? 1 : 0.1))} title="Slower by 0.1 (Shift: by 1)">−</button>
            <label className="tt-bpm-box" title="Type a tempo, or use the arrow keys (0.1; Shift: 1)">
              <input
                type="text" inputMode="decimal" value={shown} aria-label="Beats per minute"
                onChange={e => setDraft(e.target.value)}
                onBlur={() => { const v = parseFloat(draft ?? ''); if (draft !== null && isFinite(v)) setBpm(v); setDraft(null); }}
                onKeyDown={e => {
                  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  if (e.key === 'Escape') { setDraft(null); (e.target as HTMLInputElement).blur(); }
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    setDraft(null);
                    setBpm(cur.bpm + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
                  }
                }}
              />
              <span>BPM</span>
            </label>
            <button type="button" className="tt-btn sq" onClick={e => setBpm(cur.bpm + (e.shiftKey ? 1 : 0.1))} title="Faster by 0.1 (Shift: by 1)">+</button>
            <button type="button" className="tt-btn" onClick={onTap} title="Tap along to the song (4 taps or more)">Tap</button>
            <div className="tt-duo">
              <button type="button" className="tt-btn" onClick={() => onChange(scaleMap(map, 0.5))} title="Half time (every tempo in the song)">½</button>
              <button type="button" className="tt-btn" onClick={() => onChange(scaleMap(map, 2))} title="Double time (every tempo in the song)">×2</button>
            </div>
          </div>
        </div>

        <div className="tt-group">
          <span className="tt-label">Time</span>
          <div className="tt-ctrl">
            <select
              className="tt-select" value={curSig} onChange={e => setSig(e.target.value as TimeSig)}
              aria-label="Time signature"
              title="Time signature. In 6/8 and 12/8 a beat is a dotted quarter (three eighths)."
            >
              {TIME_SIGS.map(sg => <option key={sg} value={sg}>{sg}</option>)}
            </select>
          </div>
        </div>

        <div className="tt-group">
          <span className="tt-label">Line up</span>
          <div className="tt-ctrl">
            <div className="tt-duo" title="Slide the beat lines onto the hits (Shift: a quarter beat)">
              <button type="button" className="tt-btn" onClick={e => nudge(-(e.shiftKey ? period / 4 : 0.02))} aria-label="Beats earlier">◀</button>
              <span className="tt-duo-lbl">Beats</span>
              <button type="button" className="tt-btn" onClick={e => nudge(e.shiftKey ? period / 4 : 0.02)} aria-label="Beats later">▶</button>
            </div>
            <div className="tt-duo" title="Move beat 1 of the bar by one beat">
              <button type="button" className="tt-btn" onClick={() => shiftBar(-1)} aria-label="Bar 1 earlier">◀</button>
              <span className="tt-duo-lbl">Bar 1</span>
              <button type="button" className="tt-btn" onClick={() => shiftBar(1)} aria-label="Bar 1 later">▶</button>
            </div>
            <AlignButton />
          </div>
        </div>

        <div className="tt-group tt-end">
          <span className="tt-label">&nbsp;</span>
          <div className="tt-ctrl">
            <button
              type="button" className="tt-btn ghost" onClick={addChange} disabled={playheadSec === null}
              title={playheadSec === null ? 'Click the waveform to put the playhead where the tempo changes' : 'Start a new tempo at the playhead'}
            >+ Tempo change</button>
            {value && <button type="button" className="tt-btn ghost" onClick={() => { onChange(undefined); setSel(0); }} title="Back to what Runway heard">Reset</button>}
          </div>
        </div>
      </fieldset>
        <div className="tt-group">
          <span className="tt-label">&nbsp;</span>
          <div className="tt-ctrl">
            <button
              type="button" className={`tt-btn tt-lock ${locked ? 'on' : ''}`} onClick={toggleLock}
              title={locked ? 'Unlock to change the tempo again' : 'Lock this tempo and beat grid: nothing changes it (not even what Runway hears later) until you unlock it'}
            >{locked ? '🔒 Locked' : '🔓 Lock'}</button>
          </div>
        </div>
      </div>

      <fieldset className="tt-lockable" disabled={locked}>
      {cur.bpmEnd !== undefined && (
        <div className="tt-row tt-ramp-row">
          <span className="tt-label">{cur.bpmEnd < cur.bpm ? 'Slows down to' : 'Speeds up to'}</span>
          <label className="tt-bpm-box small">
            <input
              type="number" step={0.1} min={BPM_MIN} max={BPM_MAX} value={fmtBpm(cur.bpmEnd)}
              onChange={e => { const v = Number(e.target.value); if (isFinite(v) && v > 0) setSection({ bpmEnd: clampBpm(v) }); }}
              aria-label="Tempo at the end of this change"
            />
            <span>BPM by {formatDuration(end)}</span>
          </label>
        </div>
      )}

      {sections.length > 1 && (
        <div className="tt-sections">
          {sections.map((s, i) => (
            <button
              key={`${s.startSec}-${i}`} type="button"
              className={`tt-chip ${i === idx ? 'on' : ''} ${s.bpmEnd !== undefined ? 'ramp' : ''}`}
              onClick={() => { setSel(i); setDraft(null); }}
            >
              <small>{formatDuration(s.startSec)} – {formatDuration(sections[i + 1]?.startSec ?? durSec)}</small>
              {sectionLabel(s)}
            </button>
          ))}
          <button
            type="button" className="tt-chip add"
            onClick={() => setSection(cur.bpmEnd === undefined
              ? { bpmEnd: sections[idx + 1]?.bpm ?? cur.bpm }
              : { bpmEnd: undefined })}
            title={cur.bpmEnd === undefined ? 'Change the tempo gradually across this part' : 'Hold one tempo across this part'}
          >{cur.bpmEnd === undefined ? 'Make gradual' : 'Make steady'}</button>
          {idx > 0 && (
            <button
              type="button" className="tt-chip add"
              onClick={() => { commit(sections.filter((_, i) => i !== idx)); setSel(idx - 1); }}
              title="Remove this tempo change (the part before carries on)"
            >Remove change</button>
          )}
        </div>
      )}

      </fieldset>

      <div className="tt-status">
        <span className={`tt-dot ${value ? 'yours' : detected ? 'heard' : ''}`} />
        {value
          ? <>{locked ? 'Locked' : 'Your tempo (Runway won’t change it)'}{heard ? <> · Runway heard {fmtBpm(heard)}{heardSig}{differs ? ' (Reset to use it)' : ''}</> : null}</>
          : detected
            ? <>Runway heard {fmtBpm(heard ?? cur.bpm)} BPM{heardSig}{changes ? ` · ${detected.sections.length - 1} tempo change${detected.sections.length === 2 ? '' : 's'}` : ''}{(detected.confidence ?? 1) < 0.35 ? ' · the beat isn’t very clear' : ''}</>
            : null}
        {subdivOf(curSig) > 1 && <> · one beat = three eighths ({fmtBpm(cur.bpm * 3)} in eighths)</>}
        {mt?.bpm && !locked && (() => {
          const src = mt.source === 'getsongbpm' ? 'GetSongBPM' : 'MultiTracks';
          const sigTxt = mt.sig && mt.sig !== '4/4' ? ` · ${mt.sig}` : '';
          const link = <a className="tt-mt-link" href={mt.url ?? (src === 'GetSongBPM' ? 'https://getsongbpm.com' : 'https://www.multitracks.com')} target="_blank" rel="noreferrer">{src}</a>;
          return mtMatched && !value
            ? <> · <span className="tt-mt ok">matches {link} ({fmtBpm(mt.bpm)}{sigTxt})</span></>
            : <> · <span className="tt-mt">{link}: {fmtBpm(mt.bpm)}{mt.sig ? ` · ${mt.sig}` : ''}</span>
              {' '}<button type="button" className="tt-mt-use" onClick={() => {
                const h = mtHint(mt);
                if (!h) return;
                onChange({ sections: [{ startSec: (detected ?? map).sections[0]?.startSec ?? 0, bpm: h.bpm, sig: h.sig }] });
              }} title={mt.sig === '6/8' || mt.sig === '12/8' ? `Use it (${fmtBpm(mtHint(mt)?.bpm ?? 0)} per dotted quarter)` : 'Use this tempo'}>Use</button></>;
        })()}
        {tapNote && <span className="tt-note"> · {tapNote}</span>}
      </div>
    </div>
  );
}

// ── Click / metronome ──────────────────────────────────────────────────────
/**
 * Clicks on every beat while the preview plays. `position` reports the
 * song position (seconds) at a moment of the AudioContext's clock: own
 * songs know it exactly, Spotify songs estimate it from Spotify's playhead.
 */
export function useMetronome({ ctx, playing, position, beats, nums, subs, on, volume }: {
  ctx: AudioContext | null;
  playing: boolean;
  /** Song position (sec) now, or null when unknown. */
  position: () => number | null;
  beats: number[];
  nums: number[];
  /** Eighths per beat (3 in 6/8 and 12/8: the eighths tick quietly in between). */
  subs?: number[];
  on: boolean;
  volume: number;
}) {
  // Everything the scheduler reads lives in refs, so a re-render (Spotify's
  // playhead updates several times a second) never restarts it.
  const live = useRef({ position, beats, nums, subs, volume });
  live.current = { position, beats, nums, subs, volume };
  const nodes = useRef<AudioScheduledSourceNode[]>([]);
  const next = useRef<number | null>(null);   // index of the next beat to schedule
  const gainRef = useRef<GainNode | null>(null);
  const stopAll = () => {
    for (const n of nodes.current) { try { n.stop(); } catch { /* done */ } }
    nodes.current = [];
    next.current = null;
  };
  // A different beat grid (tempo edited): line the clicks up again.
  useEffect(() => { stopAll(); }, [beats]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (gainRef.current) gainRef.current.gain.value = Math.max(0, Math.min(1, volume)); }, [volume]);
  useEffect(() => {
    if (!on || !playing || !ctx) { stopAll(); return; }
    const out = ctx.createGain();
    out.gain.value = Math.max(0, Math.min(1, live.current.volume));
    out.connect(ctx.destination);
    gainRef.current = out;
    const LOOK = 0.25;
    let lastP: number | null = null;
    const tickAt = (t: number, freq: number, level: number) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      osc.connect(g); g.connect(out);
      osc.start(t); osc.stop(t + 0.06);
      osc.onended = () => { nodes.current = nodes.current.filter(n => n !== osc); };
      nodes.current.push(osc);
    };
    const tick = () => {
      const { position: pos, beats: bs, nums: ns, subs: ss } = live.current;
      const p = pos();
      if (p === null || bs.length === 0) return;
      // A real jump (seek): drop what's lined up and start from here.
      if (lastP !== null && Math.abs(p - lastP) > 0.4) stopAll();
      lastP = p;
      const now = ctx.currentTime;
      if (next.current === null) {
        let i = 0;
        while (i < bs.length && bs[i] < p + 0.02) i++;
        next.current = i;
      }
      // Each beat is scheduled once, in order: a wobble in the position
      // can't play a beat twice or skip one.
      while (next.current < bs.length && bs[next.current] <= p + LOOK) {
        const i = next.current++;
        const b = bs[i];
        const when = now + (b - p);
        if (when < now - 0.01) continue;   // already gone by
        const at = Math.max(now, when);
        tickAt(at, ns[i] === 0 ? 1760 : 1175, ns[i] === 0 ? 1 : 0.7);
        // Compound time: the eighths in between, quietly.
        const sub = ss?.[i] ?? 1;
        const nb = bs[i + 1];
        if (sub > 1 && nb !== undefined) for (let k = 1; k < sub; k++) tickAt(at + ((nb - b) * k) / sub, 880, 0.3);
      }
    };
    tick();
    const t = window.setInterval(tick, 25);
    return () => { window.clearInterval(t); stopAll(); gainRef.current = null; try { out.disconnect(); } catch { /* gone */ } };
  }, [on, playing, ctx]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Beats for a map over a song, memoised. */
export function useBeats(map: TempoMap | null, durSec: number): { beats: number[]; nums: number[]; subs: number[] } {
  // Keyed on the map's content: the same tempo arriving as a new object
  // (Spotify's waveform refreshes every second) keeps the same beats.
  const key = map ? JSON.stringify(map.sections) : '';
  return useMemo(() => {
    if (!map || !(durSec > 0)) return { beats: [], nums: [], subs: [] };
    const beats = beatsFromMap(map, durSec);
    return { beats, nums: beatNumbers(map, beats), subs: beats.map(b => subdivOf(sigAt(map, b))) };
  }, [key, durSec]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Label for the Beats switch: "87.4" or "87.4 → 72". */
export function bpmLabelOf(map: TempoMap | null, durSec: number): string | null {
  if (!map || map.sections.length === 0) return null;
  const s = map.sections.slice().sort((a, b) => a.startSec - b.startSec);
  const main = mainBpm(map, durSec);
  const last = s[s.length - 1];
  const endBpm = last.bpmEnd ?? last.bpm;
  const sg = s[0].sig && s[0].sig !== '4/4' ? ` · ${s[0].sig}` : '';
  return main === null ? null : (Math.abs(endBpm - main) >= 1 ? `${fmtBpm(main)} → ${fmtBpm(endBpm)}` : fmtBpm(main)) + sg;
}

// ── Key panel fold-down ────────────────────────────────────────────────────
/**
 * Once a song has a key, the Editor's key panel folds away; this button in
 * the Editor's header shows the key and opens the panel again.
 */
export function useKeyPanel(songId: string | null | undefined, songKey: string | undefined) {
  const [open, setOpen] = useState(!songKey);
  const last = useRef({ songId, songKey });
  useEffect(() => {
    const prev = last.current;
    last.current = { songId, songKey };
    // A new song: open when it has no key yet, folded when it has one.
    if (prev.songId !== songId) { setOpen(!songKey); return; }
    // A key was just picked: fold the panel away.
    if (songKey && songKey !== prev.songKey) setOpen(false);
  }, [songId, songKey]);
  return { open, setOpen };
}

export function KeyPanelButton({ keyLabel, colors, open, onToggle }: {
  keyLabel: string | null;
  colors: { bg: string; fg: string } | null;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button type="button" className={`key-fold-btn ${open ? 'on' : ''}`} onClick={onToggle}
      title={open ? 'Hide the key panel' : 'Show the key panel: what Runway heard, other likely keys, MultiTracks'}>
      <span className="key-fold-label">Key</span>
      {keyLabel
        ? <span className="key-fold-chip" style={colors ? { background: colors.bg, color: colors.fg } : undefined}>{keyLabel}</span>
        : <span className="key-fold-chip none">Set</span>}
      <span className="key-fold-caret" aria-hidden>{open ? '▸' : '◂'}</span>
    </button>
  );
}

// ── Drag to line up ────────────────────────────────────────────────────────
// Grab a beat line near the start and drag it onto its hit (the whole grid
// slides); then grab one near the end and drag it onto its hit: the grid
// stretches between the two, which sets the tempo exactly.
let alignOn = false;
const alignSubs = new Set<() => void>();
export function setAlignMode(on: boolean) { alignOn = on; alignSubs.forEach(f => f()); }
export function useAlignMode(): boolean {
  return useSyncExternalStore(cb => { alignSubs.add(cb); return () => { alignSubs.delete(cb); }; }, () => alignOn);
}

function AlignButton() {
  const on = useAlignMode();
  return (
    <button
      type="button" className={`tt-btn tt-align-btn ${on ? 'on' : ''}`}
      // Let go of focus so the zoom keys (+ / −) work straight away.
      onClick={e => { setAlignMode(!on); e.currentTarget.blur(); }}
      title="Drag the beat lines onto the hits: first one near the start, then one near the end (that sets the tempo). Esc to finish."
    >{on ? 'Done' : 'Drag to line up'}</button>
  );
}

export function BeatAligner({ map, durSec, pxToSec, secToPct, onPreview, onCommit }: {
  map: TempoMap | null;
  durSec: number;
  pxToSec: (px: number, width: number) => number;
  secToPct: (sec: number) => number;
  onPreview: (m: TempoMap | null) => void;
  onCommit: (m: TempoMap) => void;
}) {
  const on = useAlignMode();
  const ref = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<number | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  useEffect(() => { if (!on) { setAnchor(null); setHint(null); onPreview(null); } }, [on]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!on) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setAlignMode(false); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [on]);
  if (!on || !map) return null;

  const onDown = (e: React.PointerEvent) => {
    const el = ref.current;
    if (!el || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const rect = el.getBoundingClientRect();
    const secOf = (clientX: number) => pxToSec(clientX - rect.left, rect.width);
    const t0 = secOf(e.clientX);
    const beats = beatsFromMap(map, durSec);
    if (beats.length < 2) return;
    let i = 0;
    for (let k = 1; k < beats.length; k++) if (Math.abs(beats[k] - t0) < Math.abs(beats[i] - t0)) i = k;
    // Must grab near a line (14 px).
    const pxPerSec = rect.width / Math.max(1e-6, pxToSec(rect.width, rect.width) - pxToSec(0, rect.width));
    if (Math.abs(beats[i] - t0) * pxPerSec > 14) { setHint('Grab a beat line (click right on one) and drag it onto a hit.'); return; }
    const b = beats[i];
    const secs = map.sections.slice().sort((a, c) => a.startSec - c.startSec);
    const si = Math.max(0, secs.findIndex((s, k) => s.startSec <= b + 0.01 && (secs[k + 1]?.startSec ?? Infinity) > b + 0.01));
    const s = secs[si];
    const period = 60 / s.bpm;
    const stretch = anchor !== null && s.bpmEnd === undefined && Math.abs(b - anchor) >= period * 4;
    const nBetween = stretch ? Math.round((b - anchor!) / period) : 0;
    const mFromStart = stretch ? Math.round((anchor! - s.startSec) / period) : 0;
    let latest: TempoMap | null = null;
    const build = (tNow: number): TempoMap | null => {
      const next = secs.map(x => ({ ...x }));
      if (!stretch) {
        next[si].startSec = Math.round((s.startSec + (tNow - t0)) * 1000) / 1000;
      } else {
        const p = (tNow - anchor!) / nBetween;
        const bpm = 60 / p;
        if (!(bpm >= BPM_MIN && bpm <= BPM_MAX)) return null;
        next[si].bpm = Math.round(bpm * 100) / 100;
        next[si].startSec = Math.round((anchor! - mFromStart * p) * 1000) / 1000;
      }
      return { sections: next };
    };
    const move = (ev: PointerEvent) => { const m = build(secOf(ev.clientX)); if (m) { latest = m; onPreview(m); } };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const m = build(secOf(ev.clientX)) ?? latest;
      if (!m) { onPreview(null); return; }
      onCommit(m);
      onPreview(null);
      if (!stretch) {
        setAnchor(b + (secOf(ev.clientX) - t0));
        setHint('Now grab a beat line near the end and drag it onto its hit: that sets the tempo.');
      } else {
        setHint(`Tempo set: ${fmtBpm(m.sections[si].bpm)} BPM. Drag again to fine-tune, or press Done.`);
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return (
    <div ref={ref} className="tt-align" onPointerDown={onDown}>
      {anchor !== null && (() => {
        const pct = secToPct(anchor);
        return pct >= -1 && pct <= 101 ? <div className="tt-align-anchor" style={{ left: `${pct}%` }}><span>pinned</span></div> : null;
      })()}
      <div className="tt-align-hint">{hint ?? 'Drag a beat line near the start onto its hit.'} <span className="tt-align-zoom">+ / − to zoom</span></div>
    </div>
  );
}
