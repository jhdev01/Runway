import * as fs from 'fs';
import * as path from 'path';
import type {
  AppConfig, Track, Playlist, PadFile, ActionSequence, SpotifyTrackEdit,
  LibraryBundleManifest, LibraryBundleSpotify, LibraryImportMode, LibraryBundlePreview, LibraryImportReport,
} from '../shared/types';

/**
 * Playlist + audio bundles.
 *
 * A bundle is a plain folder (no zip — works the same on macOS and Windows
 * and the operator can open it in Finder / Explorer):
 *
 *   Runway Library 2026-11-01/
 *     library.json   ← playlists, track records (keys, trims, fades…), pads,
 *                      and the action sequences the playlists use
 *     audio/         ← every song the playlists use
 *     pads/          ← every pad file
 *     spotify.json   ← imported Spotify playlists, their settings, and each
 *                      Spotify song's key / trims / fades / 0:00 and artwork
 *     spotify-waveforms/ ← waveform captures of Spotify songs
 *
 * File paths inside library.json are RELATIVE to the bundle so it can be
 * moved anywhere. Importing copies audio into this computer's managed
 * library and rewrites paths to point there.
 *
 * Nothing here touches scheduling or timing — it only moves files and
 * edits playlist / track records.
 */

export const BUNDLE_MANIFEST = 'library.json';
export const BUNDLE_SPOTIFY = 'spotify.json';
export const BUNDLE_WAVEFORMS = 'spotify-waveforms';
const FORMAT = 'runway-library';

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const baseLower = (p: string) => path.basename(p || '').toLowerCase();

/** Pick a filename in `dir` that doesn't clash with `taken` (lowercased). */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) { taken.add(name.toLowerCase()); return name; }
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate.toLowerCase())) { taken.add(candidate.toLowerCase()); return candidate; }
  }
}

// ---------------------------------------------------------------- export ---

export async function exportLibraryBundle(
  cfg: AppConfig,
  parentDir: string,
  appVersion: string,
  extras?: { waveformsDir?: string },
): Promise<{ bundleDir: string; playlists: number; tracks: number; pads: number; missingFiles: string[]; spotifyPlaylists: number; waveforms: number }> {
  const stamp = new Date();
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const label = `${stamp.getFullYear()}-${pad2(stamp.getMonth() + 1)}-${pad2(stamp.getDate())}`;
  let bundleDir = path.join(parentDir, `Runway Library ${label}`);
  for (let i = 2; fs.existsSync(bundleDir); i++) {
    bundleDir = path.join(parentDir, `Runway Library ${label} (${i})`);
  }
  const audioOut = path.join(bundleDir, 'audio');
  const padsOut = path.join(bundleDir, 'pads');
  await fs.promises.mkdir(audioOut, { recursive: true });
  await fs.promises.mkdir(padsOut, { recursive: true });

  const missingFiles: string[] = [];

  // Every track any playlist uses, plus any library track not in a playlist
  // (so a full export really is the full library).
  const tracks = cfg.tracks ?? [];
  const takenAudio = new Set<string>();
  const outTracks: Track[] = [];
  for (const t of tracks) {
    let rel = t.filePath;
    if (t.filePath && fs.existsSync(t.filePath)) {
      const name = uniqueName(path.basename(t.filePath), takenAudio);
      await fs.promises.copyFile(t.filePath, path.join(audioOut, name));
      rel = `audio/${name}`;
    } else {
      // Keep the record (keys/trims/playlist membership) but flag it — the
      // importer will treat it as missing and offer to find it.
      missingFiles.push(t.title || path.basename(t.filePath || 'unknown'));
      rel = `audio/${path.basename(t.filePath || 'missing')}`;
    }
    outTracks.push({ ...t, filePath: rel });
  }

  const takenPads = new Set<string>();
  const outPads: PadFile[] = [];
  for (const p of cfg.pads ?? []) {
    if (p.filePath && fs.existsSync(p.filePath)) {
      const name = uniqueName(path.basename(p.filePath), takenPads);
      await fs.promises.copyFile(p.filePath, path.join(padsOut, name));
      outPads.push({ ...p, filePath: `pads/${name}` });
    } else {
      missingFiles.push(`${p.key} pad (${path.basename(p.filePath || '')})`);
    }
  }

  // The Spotify side: imported playlists, their settings, and every Spotify
  // song's key / trims / fades / 0:00, artwork and bought-copy links.
  const sp = cfg.spotify ?? {};
  const spotify: LibraryBundleSpotify = {
    playlistCache: Object.fromEntries(Object.entries(sp.playlistCache ?? {}).filter(([, pl]) => pl?.ok)),
    playlistSettings: sp.playlistSettings ?? {},
    trackEdits: sp.trackEdits ?? {},
    artCache: sp.artCache ?? {},
    ownedLinks: sp.ownedLinks ?? {},
  };
  const spotifyPlaylists = Object.keys(spotify.playlistCache ?? {}).length;
  const hasSpotify = Object.values(spotify).some(v => v && Object.keys(v).length > 0);
  if (hasSpotify) {
    await fs.promises.writeFile(path.join(bundleDir, BUNDLE_SPOTIFY), JSON.stringify(spotify), 'utf8');
  }

  // Waveform captures of Spotify songs (one small file per song).
  let waveforms = 0;
  if (extras?.waveformsDir && fs.existsSync(extras.waveformsDir)) {
    const names = fs.readdirSync(extras.waveformsDir).filter(n => /^[A-Za-z0-9]+\.json$/.test(n));
    if (names.length > 0) {
      const out = path.join(bundleDir, BUNDLE_WAVEFORMS);
      await fs.promises.mkdir(out, { recursive: true });
      for (const n of names) {
        try { await fs.promises.copyFile(path.join(extras.waveformsDir, n), path.join(out, n)); waveforms++; } catch { /* skip one bad file */ }
      }
    }
  }

  // Every action sequence travels, so an imported playlist keeps its
  // actions and the rest are there to pick on the other computer.
  const actionSequences = cfg.actionSequences ?? [];

  const manifest: LibraryBundleManifest = {
    format: FORMAT,
    version: 1,
    exportedAt: stamp.toISOString(),
    appVersion,
    playlists: cfg.playlists ?? [],
    tracks: outTracks,
    pads: outPads,
    actionSequences,
  };
  await fs.promises.writeFile(
    path.join(bundleDir, BUNDLE_MANIFEST),
    JSON.stringify(manifest, null, 2),
    'utf8',
  );
  return {
    bundleDir,
    playlists: manifest.playlists.length,
    tracks: outTracks.length,
    pads: outPads.length,
    missingFiles,
    spotifyPlaylists,
    waveforms,
  };
}

// ---------------------------------------------------------------- import ---

export async function readBundle(bundleDir: string): Promise<LibraryBundleManifest> {
  // Accept either the bundle folder or the library.json inside it.
  const manifestPath = bundleDir.toLowerCase().endsWith('.json')
    ? bundleDir
    : path.join(bundleDir, BUNDLE_MANIFEST);
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  } catch {
    throw new Error(`That folder isn't a Runway playlist export (no ${BUNDLE_MANIFEST} found).`);
  }
  const m = raw as Partial<LibraryBundleManifest>;
  if (m?.format !== FORMAT || !Array.isArray(m.playlists) || !Array.isArray(m.tracks)) {
    throw new Error(`That folder isn't a Runway playlist export.`);
  }
  return {
    format: FORMAT,
    version: m.version ?? 1,
    exportedAt: m.exportedAt ?? '',
    appVersion: m.appVersion ?? '',
    playlists: m.playlists,
    tracks: m.tracks,
    pads: Array.isArray(m.pads) ? m.pads : [],
    actionSequences: Array.isArray(m.actionSequences) ? m.actionSequences : [],
    spotify: await readBundleSpotify(path.dirname(manifestPath)),
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** spotify.json from a bundle folder; undefined for older exports without one. */
async function readBundleSpotify(root: string): Promise<LibraryBundleSpotify | undefined> {
  let raw: unknown;
  try { raw = JSON.parse(await fs.promises.readFile(path.join(root, BUNDLE_SPOTIFY), 'utf8')); } catch { return undefined; }
  if (!isObj(raw)) return undefined;
  const pick = <T,>(k: string) => (isObj(raw[k]) ? raw[k] as Record<string, T> : {});
  return {
    playlistCache: pick('playlistCache'),
    playlistSettings: pick('playlistSettings'),
    trackEdits: pick('trackEdits'),
    artCache: pick('artCache'),
    ownedLinks: pick('ownedLinks'),
  };
}

/** Waveform captures in a bundle folder, by Spotify track id. */
export function readBundleWaveforms(bundleDir: string): Record<string, unknown> {
  const root = bundleDir.toLowerCase().endsWith('.json') ? path.dirname(bundleDir) : bundleDir;
  const dir = path.join(root, BUNDLE_WAVEFORMS);
  const out: Record<string, unknown> = {};
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const m = n.match(/^([A-Za-z0-9]+)\.json$/);
    if (!m) continue;
    try { out[m[1]] = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { /* skip a damaged file */ }
  }
  return out;
}

/** Find the existing playlist an imported one corresponds to (id, then name). */
function matchPlaylist(existing: Playlist[], incoming: Playlist): Playlist | undefined {
  return existing.find(p => p.id === incoming.id)
    ?? existing.find(p => p.name.trim().toLowerCase() === incoming.name.trim().toLowerCase());
}

/** Find the existing library track an imported one corresponds to (id, then filename). */
function matchTrack(existing: Track[], incoming: Track): Track | undefined {
  return existing.find(t => t.id === incoming.id)
    ?? existing.find(t => baseLower(t.filePath) === baseLower(incoming.filePath));
}

export function previewBundle(cfg: AppConfig, m: LibraryBundleManifest, bundleDir: string): LibraryBundlePreview {
  const existing = cfg.playlists ?? [];
  return {
    bundleDir,
    exportedAt: m.exportedAt,
    playlists: m.playlists.map(p => ({
      name: p.name,
      trackCount: p.trackIds.length,
      existsAlready: !!matchPlaylist(existing, p),
    })),
    trackCount: m.tracks.length,
    padCount: m.pads.length,
    spotifyPlaylistCount: Object.keys(m.spotify?.playlistCache ?? {}).length,
    waveformCount: Object.keys(readBundleWaveforms(bundleDir)).length,
  };
}

/**
 * Apply a bundle to the config.
 *
 *  add      Every imported playlist is added as a NEW playlist. A name that
 *           already exists gets " (imported)" appended. Existing playlists
 *           are untouched.
 *  merge    A playlist with the same name gets the imported songs it doesn't
 *           already have appended at the end; its settings stay as they are.
 *           Playlists that don't exist yet are added.
 *  replace  A playlist with the same name is replaced by the imported one
 *           (songs AND settings), keeping its id so services and actions
 *           that point at it still work. Playlists not in the export are
 *           kept. Matching tracks take the imported keys/trims/fades.
 *
 * Songs are never duplicated in the library: an imported song that's
 * already in the library (same id or same filename) reuses that record.
 */
export async function applyBundle(
  cfg: AppConfig,
  m: LibraryBundleManifest,
  bundleDir: string,
  mode: LibraryImportMode,
  dirs: { audioDir: string; padsDir: string },
): Promise<{ config: AppConfig; report: LibraryImportReport }> {
  const root = bundleDir.toLowerCase().endsWith('.json') ? path.dirname(bundleDir) : bundleDir;
  await fs.promises.mkdir(dirs.audioDir, { recursive: true });
  await fs.promises.mkdir(dirs.padsDir, { recursive: true });

  const report: LibraryImportReport = {
    mode,
    playlistsAdded: 0, playlistsMerged: 0, playlistsReplaced: 0,
    tracksAdded: 0, tracksReused: 0, filesCopied: 0,
    padsAdded: 0, padsReplaced: 0,
    missingFiles: [],
  };

  // Copy one bundle file into a library dir. Reuses an identical file
  // (same name + size) already there; otherwise picks a non-clashing name.
  const copyIn = async (rel: string, destDir: string): Promise<string | null> => {
    const src = path.join(root, rel);
    if (!fs.existsSync(src)) return null;
    const name = path.basename(rel);
    let dest = path.join(destDir, name);
    if (fs.existsSync(dest)) {
      if (fs.statSync(dest).size === fs.statSync(src).size) return dest;
      const taken = new Set(fs.readdirSync(destDir).map(n => n.toLowerCase()));
      dest = path.join(destDir, uniqueName(name, taken));
    }
    await fs.promises.copyFile(src, dest);
    report.filesCopied++;
    return dest;
  };

  // ---- Tracks: map every imported track id → the id used locally.
  const tracks = [...(cfg.tracks ?? [])];
  const idMap = new Map<string, string>();
  for (const inc of m.tracks) {
    const match = matchTrack(tracks, inc);
    const copied = await copyIn(inc.filePath, dirs.audioDir);
    if (!copied) report.missingFiles.push(inc.title || path.basename(inc.filePath));

    if (match) {
      idMap.set(inc.id, match.id);
      report.tracksReused++;
      const idx = tracks.indexOf(match);
      const localMissing = !match.filePath || !fs.existsSync(match.filePath);
      if (mode === 'replace') {
        tracks[idx] = {
          ...inc,
          id: match.id,
          filePath: copied ?? match.filePath,
        };
      } else if (localMissing && copied) {
        // Keep the operator's local edits, but heal a broken file link.
        tracks[idx] = { ...match, filePath: copied };
      }
    } else {
      const id = tracks.some(t => t.id === inc.id) ? newId() : inc.id;
      idMap.set(inc.id, id);
      tracks.push({
        ...inc,
        id,
        // Missing in the bundle too → keep a path under the library dir so
        // "Fix missing audio files" can find it later by filename.
        filePath: copied ?? path.join(dirs.audioDir, path.basename(inc.filePath)),
      });
      report.tracksAdded++;
    }
  }

  // ---- Action sequences. One this computer doesn't have is added. One it
  // already has (same id, or same name) is left as it is, except in Replace
  // where the imported version wins. Applied after the playlists below,
  // once song and playlist ids are known; here we only work out which
  // local sequence each imported one corresponds to.
  const actionSequences = [...(cfg.actionSequences ?? [])];
  const incomingSeqs = (m.actionSequences ?? []).filter(a => a && typeof a.id === 'string' && Array.isArray(a.actions));
  const sameName = (a: string | undefined, b: string | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
  const matchSeq = (inc: ActionSequence) =>
    actionSequences.find(a => a.id === inc.id) ?? actionSequences.find(a => sameName(a.name, inc.name));
  const seqIdMap = new Map<string, string>();   // imported id → the id used here
  for (const inc of incomingSeqs) seqIdMap.set(inc.id, matchSeq(inc)?.id ?? inc.id);
  const localSeqIds = new Set(actionSequences.map(a => a.id));
  const plIdMap = new Map<string, string>();

  // ---- Playlists.
  const playlists = [...(cfg.playlists ?? [])];
  const nowIso = new Date().toISOString();
  const remapIds = (ids: string[]) => ids.map(id => idMap.get(id)).filter((x): x is string => !!x);
  // A playlist's actions: the matching local sequence, or the imported one
  // about to be added; dropped only when the export didn't include it.
  const cleanSeq = (id?: string) => (!id ? undefined : seqIdMap.get(id) ?? (localSeqIds.has(id) ? id : undefined));

  for (const inc of m.playlists) {
    const incomingIds = remapIds(inc.trackIds);
    const match = matchPlaylist(playlists, inc);

    if (mode === 'add' || !match) {
      let name = inc.name;
      const names = new Set(playlists.map(p => p.name.trim().toLowerCase()));
      if (names.has(name.trim().toLowerCase())) {
        name = `${inc.name} (imported)`;
        for (let i = 2; names.has(name.trim().toLowerCase()); i++) name = `${inc.name} (imported ${i})`;
      }
      const id = playlists.some(p => p.id === inc.id) ? newId() : inc.id;
      playlists.push({
        ...inc,
        id,
        name,
        trackIds: incomingIds,
        actionSequenceId: cleanSeq(inc.actionSequenceId),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      report.playlistsAdded++;
    } else if (mode === 'merge') {
      plIdMap.set(inc.id, match.id);
      const idx = playlists.indexOf(match);
      const have = new Set(match.trackIds);
      playlists[idx] = {
        ...match,
        trackIds: [...match.trackIds, ...incomingIds.filter(id => !have.has(id))],
        updatedAt: nowIso,
      };
      report.playlistsMerged++;
    } else {
      plIdMap.set(inc.id, match.id);
      const idx = playlists.indexOf(match);
      playlists[idx] = {
        ...inc,
        id: match.id,
        name: match.name,
        trackIds: incomingIds,
        actionSequenceId: cleanSeq(inc.actionSequenceId) ?? match.actionSequenceId,
        createdAt: match.createdAt,
        updatedAt: nowIso,
      };
      report.playlistsReplaced++;
    }
  }

  // ---- Pads (one per key + texture).
  const pads = [...(cfg.pads ?? [])];
  for (const inc of m.pads) {
    const copied = await copyIn(inc.filePath, dirs.padsDir);
    if (!copied) { report.missingFiles.push(`${inc.key} pad`); continue; }
    const idx = pads.findIndex(p => p.key === inc.key && p.texture === inc.texture);
    if (idx === -1) {
      pads.push({ ...inc, filePath: copied });
      report.padsAdded++;
    } else {
      const localMissing = !fs.existsSync(pads[idx].filePath);
      if (mode === 'replace' || localMissing) {
        pads[idx] = { ...inc, filePath: copied };
        report.padsReplaced++;
      }
    }
  }

  // ---- Action sequences: bring them in, with their song and playlist
  // references pointed at the local records.
  for (const inc of incomingSeqs) {
    const actions = inc.actions.map(a => {
      const p = a.payload as { type?: string; trackId?: string; playlistId?: string };
      if (p?.type === 'music_action' && p.trackId && idMap.has(p.trackId)) {
        return { ...a, payload: { ...a.payload, trackId: idMap.get(p.trackId) } };
      }
      if ((p?.type === 'arm_playlist' || p?.type === 'change_setlist') && p.playlistId && plIdMap.has(p.playlistId)) {
        return { ...a, payload: { ...a.payload, playlistId: plIdMap.get(p.playlistId) } };
      }
      return a;
    }) as ActionSequence['actions'];
    const localId = seqIdMap.get(inc.id) ?? inc.id;
    const idx = actionSequences.findIndex(a => a.id === localId);
    if (idx === -1) {
      actionSequences.push({ ...inc, id: localId, actions });
      report.actionSequencesAdded = (report.actionSequencesAdded ?? 0) + 1;
    } else if (mode === 'replace') {
      const next = { ...inc, id: localId, actions, createdAt: actionSequences[idx].createdAt };
      if (JSON.stringify({ ...next, updatedAt: '' }) !== JSON.stringify({ ...actionSequences[idx], updatedAt: '' })) {
        actionSequences[idx] = next;
        report.actionSequencesReplaced = (report.actionSequencesReplaced ?? 0) + 1;
      }
    }
  }

  // ---- Spotify: imported playlists, their settings, each song's key /
  // trims / fades / 0:00, artwork, bought-copy links.
  let spotify = cfg.spotify;
  const inc = m.spotify;
  if (inc) {
    const cur = cfg.spotify ?? {};
    const playlistCache = { ...(cur.playlistCache ?? {}) };
    for (const [id, pl] of Object.entries(inc.playlistCache ?? {})) {
      if (!pl?.ok) continue;
      if (!playlistCache[id]?.ok) { playlistCache[id] = pl; report.spotifyPlaylistsAdded = (report.spotifyPlaylistsAdded ?? 0) + 1; }
      else if (mode === 'replace') playlistCache[id] = pl;
    }
    const playlistSettings = { ...(cur.playlistSettings ?? {}) };
    for (const [id, ps] of Object.entries(inc.playlistSettings ?? {})) {
      if (!ps) continue;
      if (playlistSettings[id] && mode !== 'replace') continue;
      playlistSettings[id] = { ...ps, actionSequenceId: cleanSeq(ps.actionSequenceId) };
    }
    // Song edits: a song with nothing set here takes the imported values.
    // A song edited on both computers keeps this computer's values and
    // only fills in what's blank (Replace: the imported values win).
    const trackEdits = { ...(cur.trackEdits ?? {}) };
    const filled = (e: SpotifyTrackEdit | undefined) =>
      Object.fromEntries(Object.entries(e ?? {}).filter(([, v]) => v !== undefined && v !== null)) as SpotifyTrackEdit;
    for (const [uri, ed] of Object.entries(inc.trackEdits ?? {})) {
      const theirs = filled(ed);
      if (Object.keys(theirs).length === 0) continue;
      const mine = filled(trackEdits[uri]);
      const next = mode === 'replace' ? { ...mine, ...theirs } : { ...theirs, ...mine };
      if (JSON.stringify(next) !== JSON.stringify(mine)) {
        trackEdits[uri] = next;
        report.spotifySongsUpdated = (report.spotifySongsUpdated ?? 0) + 1;
      }
    }
    const artCache = { ...(inc.artCache ?? {}), ...(cur.artCache ?? {}) };
    const ownedLinks = { ...(cur.ownedLinks ?? {}) };
    for (const [uri, trackId] of Object.entries(inc.ownedLinks ?? {})) {
      const local = idMap.get(trackId);
      if (local && !ownedLinks[uri]) ownedLinks[uri] = local;
    }
    spotify = { ...cur, playlistCache, playlistSettings, trackEdits, artCache, ownedLinks };
  }

  return { config: { ...cfg, tracks, playlists, pads, actionSequences, ...(spotify ? { spotify } : {}) }, report };
}
