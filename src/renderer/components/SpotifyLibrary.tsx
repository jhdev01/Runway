import React, { useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../state/store';
import type { SpotifyPlaylistResult, SpotifyPlaylistSummary, SpotifyPlaylistTrack, SpotifyStatus } from '@shared/types';
import { formatDuration } from '../lib/format';
import { SpotifySongList } from './SpotifySongList';
import { SpotifyBadge } from './SpotifyBadge';
import { KeyTesterPiano } from './KeyTesterPiano';
import { BuyListPanel } from './BuyListPanel';

/**
 * Library › Spotify: import Spotify playlists, then work on their songs the
 * way the Library works on imported tracks — album art, keys, trims — and
 * try a test run. Imported playlists are what services, post-service and
 * Actions can pick from.
 */
/** Which playlist was shown, kept while you visit the Editor and come back. */
let lastFilter = 'all';

export function SpotifyLibrary({ switcher }: { switcher?: React.ReactNode } = {}) {
  const config = useAppStore(s => s.config);
  const updateConfig = useAppStore(s => s.updateConfig);
  const openSettings = useAppStore(s => s.openSettings);
  const cache = config.spotify?.playlistCache ?? {};
  const artCache = config.spotify?.artCache ?? {};
  const imported = Object.entries(cache)
    .filter(([, pl]) => pl.ok)
    .sort((a, b) => (a[1].name ?? '').localeCompare(b[1].name ?? ''));

  const [status, setStatus] = useState<SpotifyStatus | null>(null);
  const [mine, setMine] = useState<SpotifyPlaylistSummary[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilterState] = useState<string>(() => (lastFilter === 'all' || cache[lastFilter] ? lastFilter : 'all'));
  const setFilter = (f: string) => { lastFilter = f; setFilterState(f); };
  const [artProgress, setArtProgress] = useState<{ done: number; total: number } | null>(null);
  const [padOpen, setPadOpen] = useState(false);
  const [buyOpen, setBuyOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [q, setQ] = useState('');

  useEffect(() => { void window.runway?.spotify?.status().then(setStatus); }, []);
  const loadMine = async () => {
    setMine(null);
    const r = await window.runway.spotify.listPlaylists();
    setMine(r.ok ? (r.playlists ?? []) : []);
    if (!r.ok) setNote(r.reason ?? 'Couldn’t load your Spotify playlists.');
  };

  const saveCache = (id: string, pl: SpotifyPlaylistResult | null) => {
    const latest = useAppStore.getState().config.spotify;
    const next = { ...(latest?.playlistCache ?? {}) };
    if (pl) next[id] = pl; else delete next[id];
    updateConfig({ spotify: { ...latest, playlistCache: next } });
  };

  const importPlaylist = async (id: string) => {
    setPicking(false);
    setBusy(id);
    setNote(null);
    try {
      const r = await window.runway.spotify.readPlaylist(`spotify:playlist:${id}`);
      if (r.ok && r.playlistId) {
        saveCache(r.playlistId, r);
        setFilter(r.playlistId);
        setNote(`Imported “${r.name}” — ${r.tracks?.length ?? 0} songs${r.skipped ? ` (${r.skipped} skipped: podcasts or local files)` : ''}.`);
      } else setNote(r.reason ?? 'Couldn’t read that playlist.');
    } finally { setBusy(null); }
  };

  const reloadAll = async () => {
    setBusy('all');
    setNote(null);
    let ok = 0;
    try {
      for (const [id] of imported) {
        const r = await window.runway.spotify.readPlaylist(`spotify:playlist:${id}`);
        if (r.ok) { saveCache(id, r); ok++; }
      }
      setNote(`Reloaded ${ok} of ${imported.length} playlist${imported.length === 1 ? '' : 's'} from Spotify.`);
    } finally { setBusy(null); }
  };

  // Songs across the shown playlist(s), one row per song.
  const songs: SpotifyPlaylistTrack[] = useMemo(() => {
    const lists = filter === 'all' ? imported.map(([, pl]) => pl) : [cache[filter]].filter(Boolean);
    const seen = new Set<string>();
    const out: SpotifyPlaylistTrack[] = [];
    for (const pl of lists) for (const t of pl?.tracks ?? []) {
      if (seen.has(t.uri)) continue;
      seen.add(t.uri);
      out.push(t);
    }
    return out;
  }, [filter, cache]); // eslint-disable-line react-hooks/exhaustive-deps
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? songs.filter(t => `${t.title} ${t.artist ?? ''}`.toLowerCase().includes(needle))
    : songs;

  const downloadArt = async () => {
    const targets = songs.filter(t => t.albumArtUrl && !artCache[t.uri]);
    setArtProgress({ done: 0, total: targets.length });
    let done = 0, failed = 0;
    for (const t of targets) {
      const r = await window.runway.spotify.fetchArt(t.albumArtUrl!);
      if (r.ok && r.dataUrl) {
        const latest = useAppStore.getState().config.spotify;
        updateConfig({ spotify: { ...latest, artCache: { ...(latest?.artCache ?? {}), [t.uri]: r.dataUrl } } });
      } else failed++;
      done++;
      setArtProgress({ done, total: targets.length });
    }
    setArtProgress(null);
    setNote(targets.length === 0
      ? 'All artwork here is already downloaded.'
      : `Downloaded artwork for ${done - failed} song${done - failed === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}.`);
  };

    const totalSec = shown.reduce((a, t) => a + t.durationMs / 1000, 0);
  const importable = (mine ?? []).filter(p => !cache[p.id]);

  if (status && !status.connected) {
    return (
      <div className="library-view">
        <header className="library-toolbar">
          <div className="library-title"><strong>Library</strong>{switcher}</div>
        </header>
        <div style={{ padding: '20px 26px' }}>
        <div className="settings-section-title">Spotify isn’t connected</div>
        <div className="settings-section-sub">Connect your Spotify account once in Settings › Spotify, then import playlists here.</div>
        <button className="btn-secondary" onClick={() => openSettings('spotify')}>Open Spotify settings</button>
        </div>
      </div>
    );
  }

  return (
    <div className="library-view">
      <header className="library-toolbar">
        <div className="library-title">
          <strong>Library</strong>
          {switcher}
        </div>
        <div style={{ position: 'relative' }}>
          <button
            className="library-upload"
            onClick={() => { setPicking(p => !p); setMoreOpen(false); if (mine === null) void loadMine(); }}
            disabled={busy !== null}
          >
            {busy && busy !== 'all' ? 'Importing…' : '+ Import playlist'}
          </button>
          {picking && (
            <div className="post-pick-pop" style={{ top: 'calc(100% + 6px)', bottom: 'auto', right: 'auto', left: 0, minWidth: 280 }}>
              {mine === null && <div className="post-pick-empty">Loading your playlists…</div>}
              {mine !== null && importable.length === 0 && <div className="post-pick-empty">All your playlists are imported.</div>}
              {importable.map(p => (
                <button key={p.id} type="button" className="post-pick-row" onClick={() => void importPlaylist(p.id)}>
                  <span className="post-pick-check" />
                  <span className="post-pick-name">{p.name}{p.songCount !== undefined ? ` (${p.songCount})` : ''}</span>
                </button>
              ))}
              <div className="post-pick-empty" style={{ fontSize: 11 }}>Only playlists you made or collaborate on can be read.</div>
            </div>
          )}
        </div>
        <button
          className={`library-refresh ${padOpen ? 'active' : ''}`}
          onClick={() => setPadOpen(o => !o)}
          title={padOpen ? 'Close the pad player' : 'Play pads in different keys against a Spotify song to find its key by ear'}
        >
          {padOpen ? 'Close pad player' : 'Pad player'}
        </button>
        <div style={{ position: 'relative' }}>
          <button
            className={`library-refresh ${moreOpen ? 'active' : ''}`}
            onClick={() => { setMoreOpen(o => !o); setPicking(false); }}
            disabled={busy !== null && busy !== 'all'}
            title="Reload, artwork and the buy list"
          >
            {busy === 'all' ? 'Reloading…' : artProgress ? `Artwork ${artProgress.done}/${artProgress.total}` : 'More ▾'}
          </button>
          {moreOpen && (
            <div className="post-pick-pop lib-more-pop" style={{ top: 'calc(100% + 6px)', bottom: 'auto', right: 'auto', left: 0, minWidth: 260 }}>
              <button type="button" className="post-pick-row" disabled={busy !== null || imported.length === 0}
                onClick={() => { setMoreOpen(false); void reloadAll(); }}>
                <span className="post-pick-name">Reload from Spotify<small>Pick up songs added or removed in Spotify</small></span>
              </button>
              <button type="button" className="post-pick-row" disabled={artProgress !== null || songs.length === 0}
                onClick={() => { setMoreOpen(false); void downloadArt(); }}>
                <span className="post-pick-name">Download artwork<small>Album art shows even without internet</small></span>
              </button>
              <button type="button" className="post-pick-row" disabled={songs.length === 0}
                onClick={() => { setMoreOpen(false); setBuyOpen(o => !o); }}>
                <span className="post-pick-name">{buyOpen ? 'Hide buy list' : 'Buy list'}<small>Buy songs you don’t own yet and bring them into Your songs</small></span>
              </button>
            </div>
          )}
        </div>
        <input
          className="library-search"
          type="text"
          placeholder="Search title, artist…"
          value={q}
          onChange={e => setQ(e.target.value)}
        />
      </header>

      <div className="library-chips" role="group" aria-label="Which playlist">
        <button type="button" className={`library-chip ${filter === 'all' ? 'on' : ''}`} onClick={() => setFilter('all')}>All songs</button>
        {imported.map(([id, pl]) => (
          <button key={id} type="button" className={`library-chip sp ${filter === id ? 'on' : ''}`} onClick={() => setFilter(id)}>
            {pl.name} <span className="library-chip-n">{pl.tracks?.length ?? 0}</span>
          </button>
        ))}
        <span className="library-chips-count">
          {shown.length} of {songs.length} song{songs.length === 1 ? '' : 's'}{shown.length ? ` · ${formatDuration(totalSec)}` : ''}
        </span>
      </div>

      <div className="sp-lib-body">
        {note && <div className="settings-field-sub" style={{ marginBottom: 6 }}>{note}</div>}
        {buyOpen && songs.length > 0 && (
          <BuyListPanel
            songs={songs}
            title={filter === 'all' ? 'All songs' : (cache[filter]?.name ?? 'Spotify playlist')}
            onClose={() => setBuyOpen(false)}
          />
        )}
        {imported.length === 0 ? (
          <div className="settings-section-sub" style={{ marginTop: 16 }}>
            No Spotify playlists yet. Press <strong>+ Import playlist</strong> to bring one in. Imported playlists show up in
            service settings, post-service and Actions, marked <SpotifyBadge />.
          </div>
        ) : (
          <>
            <SpotifySongList tracks={shown} />
            <div className="settings-field-sub" style={{ marginTop: 10 }}>
              Plan a set and try a test run in <strong>Playlists › Spotify</strong>.
            </div>
          </>
        )}
      </div>
      {padOpen && <KeyTesterPiano controlSpotify onClose={() => setPadOpen(false)} />}
    </div>
  );
}
