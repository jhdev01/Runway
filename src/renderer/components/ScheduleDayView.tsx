import React, { useMemo, useState } from 'react';
import { useAppStore } from '../state/store';
import { todayISO, formatTime12h, parseTime, dayName, formatDateLong } from '../lib/format';
import { resolveServiceFirstSongKey } from '@shared/types';
import type { KeyName } from '@shared/types';
import { keyColor, displayKey } from '@shared/music';
import type { ServiceInstance, WeeklyPatternEntry } from '@shared/types';

/**
 * Schedule › Day: the day drawn top to bottom like a calendar. Each
 * service is anchored on its start time (the big time on the bright line);
 * the blue band above it is the pre-service music, labelled with when it
 * starts. Weekly times that aren't made into services yet show dashed.
 * A red line marks now. Display only: nothing here changes timing.
 */
const HOUR_PX = 120;

function dateAt(date: string, hhmm: string): number {
  const d = new Date(date + 'T00:00:00');
  const [h, m] = hhmm.split(':').map(Number);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}
function addDays(iso: string, n: number): string {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + n);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function ScheduleDayView({ onEdit, onEditKey }: {
  onEdit: (serviceId: string) => void;
  onEditKey: (serviceId: string) => void;
}) {
  const services = useAppStore(s => s.config.services);
  const playlists = useAppStore(s => s.config.playlists);
  const weeklyPattern = useAppStore(s => s.config.weeklyPattern);
  const weeklyAuto = useAppStore(s => s.config.weeklyPatternMode === 'auto_rotate');
  const skipped = useAppStore(s => s.config.skippedServiceDates);
  const defaultLeadSec = useAppStore(s => s.config.defaults.autoStartTargetSec ?? 900);
  const spotifyCache = useAppStore(s => s.config.spotify?.playlistCache);
  const actionSequences = useAppStore(s => s.config.actionSequences ?? []);
  const keyMode = useAppStore(s => s.config.defaults.keyDisplayMode ?? 'sharp');
  const today = todayISO();
  const [date, setDate] = useState(() => {
    // Open on the first day from today that has a service.
    const next = services.filter(s => s.date >= today).map(s => s.date).sort()[0];
    return next ?? today;
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const week = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(today, i)), [today]);
  const dayServices = useMemo(
    () => services.filter(s => s.date === date).sort((a, b) => a.startTime.localeCompare(b.startTime)),
    [services, date],
  );
  const nowMs = Date.now();

  // Weekly times for a date that aren't services yet (and weren't removed).
  const weeklyDue = (d: string): WeeklyPatternEntry[] => {
    const dow = new Date(d + 'T00:00:00').getDay();
    return weeklyPattern
      .filter(p => p.enabled && p.dayOfWeek === dow)
      .filter(p => !services.some(sv => sv.date === d && sv.startTime === p.startTime))
      .filter(p => !skipped.includes(`${d}|${p.startTime}`))
      .filter(p => dateAt(d, p.startTime) > nowMs);
  };

  type Item =
    | { kind: 'service'; id: string; s: ServiceInstance; start: number; musicStart: number }
    | { kind: 'weekly'; id: string; w: WeeklyPatternEntry; start: number; musicStart: number };
  const items: Item[] = [
    ...dayServices.map((s): Item => {
      const start = dateAt(s.date, s.startTime);
      return { kind: 'service', id: s.id, s, start, musicStart: start - Math.max(0, s.autoStartTargetSec) * 1000 };
    }),
    ...weeklyDue(date).map((w): Item => {
      const start = dateAt(date, w.startTime);
      return { kind: 'weekly', id: `w-${w.id}`, w, start, musicStart: start - Math.max(0, w.autoStartTargetSec ?? defaultLeadSec) * 1000 };
    }),
  ].sort((a, b) => a.start - b.start);
  const blocks = items.map((it, i) => {
    const nextMusic = items[i + 1]?.musicStart ?? Infinity;
    // The service itself: shown up to the next one's music, at most 75 min.
    const end = Math.max(it.start + 20 * 60_000, Math.min(it.start + 75 * 60_000, nextMusic));
    return { ...it, end };
  });

  const minMs = blocks.length ? Math.min(...blocks.map(b => b.musicStart)) : dateAt(date, '08:00');
  const maxMs = blocks.length ? Math.max(...blocks.map(b => b.end)) : dateAt(date, '12:00');
  const top = new Date(minMs); top.setMinutes(0, 0, 0); top.setHours(top.getHours() - (top.getTime() === minMs ? 1 : 0));
  const startMs = top.getTime();
  const endMs = Math.ceil((maxMs + 30 * 60_000 - startMs) / 3_600_000) * 3_600_000 + startMs;
  const y = (ms: number) => ((ms - startMs) / 3_600_000) * HOUR_PX;
  const hours: number[] = [];
  for (let t = startMs; t <= endMs; t += 3_600_000) hours.push(t);

  const sel = dayServices.find(s => s.id === selectedId) ?? dayServices[0];
  const plName = (id?: string) => playlists.find(p => p.id === id)?.name;
  const musicName = (s: { spotifyPlaylistId?: string; spotifyPlaylistName?: string; preServicePlaylistId?: string }) =>
    s.spotifyPlaylistId
      ? `${s.spotifyPlaylistName ?? spotifyCache?.[s.spotifyPlaylistId]?.name ?? 'Spotify playlist'} · Spotify`
      : plName(s.preServicePlaylistId);
  const postName = (id?: string) => {
    if (!id) return undefined;
    if (id.startsWith('spotify:')) return `${spotifyCache?.[id.slice(8)]?.name ?? 'Spotify playlist'} · Spotify`;
    return plName(id);
  };
  const leadLabel = (sec: number) => {
    const m = Math.round(sec / 60);
    return m >= 1 ? `${m} min before` : `${Math.round(sec)} sec before`;
  };
  const statusLabel = (st: ServiceInstance['status']) => st === 'queued' ? 'Armed' : st === 'live' ? 'Live' : st === 'completed' ? 'Done' : 'Scheduled';

  return (
    <div className="sched-day-view">
      <div className="sched-week" role="tablist" aria-label="Days">
        {week.map(d => {
          const n = services.filter(s => s.date === d).length;
          const w = weeklyDue(d).length;
          const dt = new Date(d + 'T00:00:00');
          return (
            <button key={d} type="button" role="tab" aria-selected={d === date}
              className={`sched-week-day ${d === date ? 'on' : ''}`} onClick={() => { setDate(d); setSelectedId(null); }}>
              <span className="sched-week-dow">{d === today ? 'Today' : dt.toLocaleDateString([], { weekday: 'short' })}</span>
              <span className="sched-week-num">{dt.getDate()}</span>
              <span className={`sched-week-count ${n ? '' : 'none'}`}>
                {n ? `${n} service${n === 1 ? '' : 's'}` : w ? `${w} weekly` : '—'}
              </span>
            </button>
          );
        })}
      </div>

      <div className={`sched-day-body ${sel ? '' : 'no-detail'}`}>
        <div className="sched-timeline" style={{ height: y(endMs) + 20 }}>
          {hours.map(h => (
            <div key={h} className="sched-hour" style={{ top: y(h) }}>
              <span>{clock(h)}</span>
            </div>
          ))}
          {blocks.length === 0 && <div className="sched-day-empty">No services on this day.</div>}
          {blocks.map(b => {
            const musicPx = y(b.start) - y(b.musicStart);
            const roomy = musicPx >= 30;
            const lead = (b.start - b.musicStart) / 1000;
            const src = b.kind === 'service' ? b.s : b.w;
            const music = musicName(src);
            const post = postName(src.postServicePlaylistId);
            const name = src.name || 'Service';
            const k = b.kind === 'service' ? resolveServiceFirstSongKey(b.s, services).value as KeyName | undefined : undefined;
            const body = (
              <>
                <div className="sched-block music" style={{ height: musicPx }}>
                  {roomy && (
                    <>
                      <span className="sched-block-mtime">{clock(b.musicStart)}</span>
                      <span className="sched-block-mtext">Music starts{music ? ` · ${music}` : ''}</span>
                      <span className="sched-block-mlen">{leadLabel(lead)}</span>
                    </>
                  )}
                </div>
                <div className="sched-block service" style={{ height: y(b.end) - y(b.start) }}>
                  <div className="sched-block-start">
                    <span className="sched-block-time">{clock(b.start)}</span>
                    <span className="sched-block-name">{name}</span>
                    {k && <span className="sched-day-key" style={{ background: keyColor(k).bg, color: keyColor(k).fg }}>{displayKey(k, keyMode)}</span>}
                    {b.kind === 'service' && b.s.status !== 'scheduled' && <span className={`svc-a-pill ${b.s.status}`}>{statusLabel(b.s.status)}</span>}
                    {b.kind === 'weekly' && <span className="svc-a-origin weekly">Every {dayName(b.w.dayOfWeek)}</span>}
                  </div>
                  <span className="sched-block-sub">
                    {lead <= 0 ? 'Music is started by hand' : !roomy ? `Music starts ${clock(b.musicStart)}${music ? ` · ${music}` : ''}` : null}
                    {(lead <= 0 || !roomy) && post ? ' · ' : ''}
                    {post ? `Then post-service: ${post}` : null}
                  </span>
                  {b.kind === 'weekly' && (
                    <span className="sched-block-sub faint">
                      {weeklyAuto ? 'From your weekly schedule. Shows up as a service on its own a day or two before.' : 'From your weekly schedule. Load it under Every week to set it up.'}
                    </span>
                  )}
                </div>
              </>
            );
            const style = { top: y(b.musicStart), height: y(b.end) - y(b.musicStart) };
            return b.kind === 'service' ? (
              <button key={b.id} type="button" className={`sched-block-group ${sel?.id === b.s.id ? 'on' : ''}`}
                onClick={() => setSelectedId(b.s.id)} style={style}>
                {body}
              </button>
            ) : (
              <div key={b.id} className="sched-block-group ghost" style={style}>{body}</div>
            );
          })}
          {date === today && nowMs >= startMs && nowMs <= endMs && (
            <div className="sched-now" style={{ top: y(nowMs) }}><span>{clock(nowMs)}</span></div>
          )}
        </div>

        {sel && (() => {
          const start = dateAt(sel.date, sel.startTime);
          const lead = Math.max(0, sel.autoStartTargetSec);
          const k = resolveServiceFirstSongKey(sel, services).value as KeyName | undefined;
          const rows: [string, React.ReactNode][] = [
            ['Music starts', lead > 0 ? <>{clock(start - lead * 1000)} <em>{leadLabel(lead)}</em></> : 'By hand'],
            ['Pre-service', musicName(sel) ?? 'None'],
            ['First-song key', (
              <button type="button" className={`svc-a-key ${k ? '' : 'empty'}`}
                style={k ? { background: keyColor(k).bg, color: keyColor(k).fg } : undefined}
                onClick={() => onEditKey(sel.id)} title="The key the music lands in. Click to change">
                {k ? displayKey(k, keyMode) : 'Set key'}
              </button>
            )],
            ['Post-service', postName(sel.postServicePlaylistId) ?? 'None'],
            ['Post-service actions', actionSequences.find(a => a.id === sel.postActionSequenceIdOverride)?.name ?? 'From the playlist'],
          ];
          return (
            <aside className="sched-day-detail">
              <div className="sched-day-detail-eyebrow">{formatDateLong(sel.date)}</div>
              <div className="sched-day-detail-time">{clock(start)}</div>
              <div className="sched-day-detail-title">
                {sel.name || 'Service'}
                <span className={`svc-a-pill ${sel.status}`}>{statusLabel(sel.status)}</span>
              </div>
              {rows.map(([label, v]) => (
                <div key={label} className="sched-day-detail-row"><span>{label}</span><strong>{v}</strong></div>
              ))}
              <button type="button" className="btn-primary" onClick={() => onEdit(sel.id)}>Edit this service</button>
            </aside>
          );
        })()}
      </div>
    </div>
  );
}
