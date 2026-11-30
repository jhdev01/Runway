/**
 * Scan waveforms: plays Spotify songs that don't have a waveform yet
 * straight through, one after another, so the waveform recorder (Settings ›
 * Spotify › Draw waveforms) hears them. Runs in the background: it keeps
 * going while the operator uses other screens and can be left alone.
 *
 * Safety: it never runs while a service, test run or post-service is
 * playing, and stops on its own when a service is armed to start music
 * within the next few minutes. It only plays songs; it never arms, changes
 * or times anything.
 */

import { useEffect, useState } from 'react';
import type { SpotifyPlaylistTrack } from '@shared/types';
import { useAppStore } from '../state/store';
import { spotifyServiceRun, spotifyTestRun } from './spotifyTestRun';
import { spotifyFreePlay } from './spotifyPost';

export interface WaveformScanState {
  running: boolean;
  idx: number;          // 1-based song being scanned
  uri: string;          // song being scanned
  posSec: number;       // where it's up to
  durSec: number;
  total: number;
  title: string;
  note: string | null;  // last result / why it stopped
}

const DONE_AT = 0.95;              // a song counts as scanned at this coverage
/** Quick scans hear this much of each song's start and end, unless set in Settings. */
export const DEFAULT_EDGE_SEC = 30;
/** Seconds of each end to scan, or undefined for whole songs (Settings › Spotify). */
export const scanEdgesSec = (): number | undefined => {
  const sp = useAppStore.getState().config.spotify;
  if ((sp?.waveformScan ?? 'edges') !== 'edges') return undefined;
  const n = sp?.waveformScanSec;
  return typeof n === 'number' && Number.isFinite(n) && n >= 5 ? Math.min(n, 600) : DEFAULT_EDGE_SEC;
};
const STOP_BEFORE_SERVICE_MS = 5 * 60_000;
/** An incomplete song isn't scanned again by Scan all for this long (Re-scan this song still can). */
const RETRY_AFTER_MS = 3 * 86400_000;

function markTried(uri: string): void {
  const st = useAppStore.getState();
  const sp = st.config.spotify;
  const tried = { ...(sp?.waveformScanTried ?? {}), [uri]: Date.now() };
  // Keep the list from growing forever: drop entries older than 30 days.
  for (const [k, at] of Object.entries(tried)) if (Date.now() - at > 30 * 86400_000) delete tried[k];
  st.updateConfig({ spotify: { ...sp, waveformScanTried: tried } });
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Why scanning can't run right now, or null when it can. */
export function waveformScanBlocked(): string | null {
  if (spotifyServiceRun.isActive() || spotifyTestRun.isActive() || spotifyFreePlay.isActive()) {
    return 'Spotify is playing for a service or test.';
  }
  const r = useAppStore.getState().currentRunway;
  if (r && (r.phase === 'music' || r.phase === 'pad')) return 'A service is playing.';
  if (r && r.phase === 'queued' && r.musicStartMs - Date.now() < STOP_BEFORE_SERVICE_MS) {
    return 'A service’s music starts within 5 minutes.';
  }
  return null;
}

/** Every song in every imported Spotify playlist, once each. */
export function allImportedSpotifySongs(): SpotifyPlaylistTrack[] {
  const cache = useAppStore.getState().config.spotify?.playlistCache ?? {};
  const seen = new Set<string>();
  const out: SpotifyPlaylistTrack[] = [];
  for (const pl of Object.values(cache)) {
    for (const t of pl?.tracks ?? []) {
      if (seen.has(t.uri)) continue;
      seen.add(t.uri);
      out.push(t);
    }
  }
  return out;
}

class WaveformScanner {
  private state: WaveformScanState = { running: false, idx: 0, uri: '', posSec: 0, durSec: 0, total: 0, title: '', note: null };
  private listeners = new Set<(s: WaveformScanState) => void>();
  private stopRequested = false;

  getState() { return this.state; }
  subscribe(fn: (s: WaveformScanState) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
  private set(p: Partial<WaveformScanState>) {
    this.state = { ...this.state, ...p };
    for (const fn of this.listeners) fn(this.state);
  }

  stop() { if (this.state.running) logSpotifyOperator('waveform scan stopped'); this.stopRequested = true; }

  /** `force`: scan even songs that already have a waveform (re-scan one song). */
  /**
   * `force`: scan even songs that already have a waveform (re-scan one song).
   * `more`: hear more of one song (Scan more): play from `fromSec` for
   * `forSec` seconds (to the end if longer), adding to what Runway heard.
   */
  async start(tracks: SpotifyPlaylistTrack[], opts?: { force?: boolean; more?: { fromSec: number; forSec: number } }): Promise<void> {
    if (this.state.running) return;
    const blocked = waveformScanBlocked();
    if (blocked) { this.set({ note: `${blocked} Scan when it’s done.` }); return; }
    const uris = [...new Set(tracks.map(t => t.uri))];
    const more = opts?.more;
    const edges = more ? undefined : scanEdgesSec();
    const cov = await window.runway.spotify.waveformCoverage(uris, edges);
    // Songs drawn before Runway listened for keys (or whose listen was too
    // short) have a waveform but no key: they're played again for the key.
    const keys = await window.runway.spotify.waveformKeys(uris).catch(() => ({} as Record<string, unknown>));
    const needsKey = new Set(uris.filter(u => !keys[u]));
    const tried = useAppStore.getState().config.spotify?.waveformScanTried ?? {};
    const incomplete = uris.filter(u => (cov[u] ?? 0) < DONE_AT || needsKey.has(u));
    // Scanned recently and still incomplete: don't play it again on every scan.
    const recentlyTried = opts?.force ? [] : incomplete.filter(u => Date.now() - (tried[u] ?? 0) < RETRY_AFTER_MS && (cov[u] ?? 0) > 0);
    const todo = uris
      .filter(u => opts?.force || (incomplete.includes(u) && !recentlyTried.includes(u)))
      .map(u => tracks.find(t => t.uri === u)!)
      .filter(Boolean);
    const skippedNote = recentlyTried.length
      ? ` ${recentlyTried.length} song${recentlyTried.length === 1 ? ' was' : 's were'} scanned in the last 3 days without a full result and ${recentlyTried.length === 1 ? 'was' : 'were'} skipped; open ${recentlyTried.length === 1 ? 'it' : 'one'} in the editor and press Re-scan this song to try again.`
      : '';
    if (todo.length === 0) { this.set({ note: (recentlyTried.length ? 'Nothing new to scan.' : 'Every song already has a waveform and a key reading.') + skippedNote }); return; }
    logSpotifyOperator('waveform scan started', { songs: todo.length, edgesSec: edges ?? 'whole songs' });

    const check = await window.runway.spotify.player({ op: 'check' });
    if (!check.ok) { this.set({ note: check.reason ?? 'Spotify isn’t open.' }); return; }
    // Re-scan: what's heard this time replaces the song's drawing (parts not
    // played keep theirs), so anything drawn wrongly before goes away.
    if (opts?.force && !more) for (const t of todo) await window.runway.spotify.waveformClear?.(t.uri).catch(() => undefined);
    // The recorder needs to hear something: Spotify's own volume can't be
    // (near) zero. The Mac itself can be muted.
    const origVol = check.volume ?? 70;
    const raised = origVol < 20;
    if (raised) await window.runway.spotify.player({ op: 'volume', volume: 50 });

    this.stopRequested = false;
    let done = 0;
    let why: string | null = null;
    this.set({ running: true, idx: 0, total: todo.length, title: '', note: null });
    try {
      for (const t of todo) {
        if (this.stopRequested) { why = 'Scan stopped.'; break; }
        const blocked2 = waveformScanBlocked();
        if (blocked2) { why = `Scan paused: ${blocked2}`; break; }
        this.set({ idx: done + 1, title: t.title, uri: t.uri, posSec: 0, durSec: t.durationMs / 1000 });
        const r = await window.runway.spotify.player({ op: 'play', uri: t.uri });
        if (!r.ok) { why = r.reason ?? 'Couldn’t play in Spotify.'; break; }
        if (!r.wasFrontmost) window.setTimeout(() => { void window.runway.spotify.player({ op: 'background' }); }, 800);
        const durSec = t.durationMs / 1000;
        // Quick scan: hear the start, jump to the last EDGE_SEC, hear the end.
        // Songs too short to be worth jumping in are played through.
        const quick = !!edges && durSec > edges * 2 + 10;
        let jumped = !quick;
        let limit = Date.now() + t.durationMs + 20_000;
        let started = false;
        let lastPos = 0;
        // Scan more: go straight to the part to hear.
        if (more) {
          await sleep(600);
          await window.runway.spotify.player({ op: 'seek', positionSec: Math.max(0, more.fromSec) });
          lastPos = more.fromSec;
          limit = Date.now() + (more.forSec + 20) * 1000;
        }
        while (Date.now() < limit) {
          await sleep(1000);
          if (this.stopRequested) break;
          if (waveformScanBlocked()) break;
          const st = await window.runway.spotify.player({ op: 'state' });
          if (st.ok && st.trackUri === t.uri && st.positionSec !== undefined) this.set({ posSec: st.positionSec });
          if (st.ok && st.trackUri === t.uri) {
            const pos = st.positionSec ?? 0;
            // Back at the start of the same song: Spotify's Repeat started it
            // over after it ended. The song is done; don't hear it all again.
            if (started && jumped && pos + 5 < lastPos && !(more && pos + 5 < more.fromSec && lastPos <= more.fromSec + 1)) break;
            started = true;
            lastPos = pos;
            // Reached the end: done (don't wait for Spotify to move on or repeat).
            if (jumped && pos >= durSec - 0.8) break;
            // Scan more: heard what was asked for.
            if (more && pos >= more.fromSec + more.forSec) break;
            // Someone paused Spotify: carry on rather than wait forever.
            if (st.playerState === 'paused') await window.runway.spotify.player({ op: 'resume' });
          } else if (started) break;  // song ended / moved on
          if (!jumped && st.ok && st.trackUri === t.uri && (st.positionSec ?? 0) >= edges! + 1) {
            // Start heard; skip the middle. (A second early so the edges overlap.)
            await window.runway.spotify.player({ op: 'seek', positionSec: Math.max(edges! + 1, durSec - edges! - 1.5) });
            jumped = true;
            lastPos = durSec - edges! - 1.5;
            continue;
          }
          // Waveform done early? Stop, unless the key still needs hearing:
          // then play the end through so there's enough sound for it.
          if (!opts?.force && jumped && !needsKey.has(t.uri)) {
            const c = await window.runway.spotify.waveformCoverage([t.uri], edges);
            if ((c[t.uri] ?? 0) >= 0.98) break;
          }
        }
        markTried(t.uri);
        done++;
      }
    } finally {
      // Don't touch Spotify if a service has taken it over meanwhile.
      const r = useAppStore.getState().currentRunway;
      const musicSoon = !!r && r.phase === 'queued' && r.musicStartMs - Date.now() < 8000;
      if (!musicSoon && !spotifyServiceRun.isActive() && !spotifyTestRun.isActive() && !spotifyFreePlay.isActive()) {
        await window.runway.spotify.player({ op: 'pause' });
        if (raised) await window.runway.spotify.player({ op: 'volume', volume: origVol });
      }
      const after = await window.runway.spotify.waveformCoverage(todo.map(t => t.uri), edges).catch(() => ({} as Record<string, number>));
      const ok = todo.filter(t => (after[t.uri] ?? 0) >= DONE_AT).length;
      // Key readings are saved when each song ends; give the last one a moment.
      await sleep(1500);
      const keysAfter = await window.runway.spotify.waveformKeys(todo.map(t => t.uri)).catch(() => ({} as Record<string, unknown>));
      const keyed = todo.filter(t => keysAfter[t.uri]).length;
      const keyNote = ` ${keyed} of ${todo.length} have a key reading.`;
      this.set({
        running: false, idx: 0, title: '', uri: '', posSec: 0,
        note: `${why ? why + ' ' : ''}${ok} of ${todo.length} song${todo.length === 1 ? '' : 's'} now have a waveform.${keyNote}${skippedNote}`,
      });
    }
  }
}

export const waveformScanner = new WaveformScanner();

/** Live scan progress for components. */
export function useWaveformScan(): WaveformScanState {
  const [st, setSt] = useState(waveformScanner.getState());
  useEffect(() => waveformScanner.subscribe(setSt), []);
  return st;
}

/**
 * timing.log line for something the operator did to Spotify outside a
 * service (Library plays, previews, edits). Flags it when a Spotify service
 * run was playing, since that takes Spotify away from the service.
 */
export function logSpotifyOperator(what: string, detail?: Record<string, unknown>): void {
  try {
    const live = spotifyServiceRun.isActive() || spotifyFreePlay.isActive();
    console.log(`[operator] ${what}`, { ...(detail ?? {}), ...(live ? { warning: 'a Spotify service / post-service was playing' } : {}) });
  } catch { /* logging only */ }
}
