import { ScheduleDayView } from '../components/ScheduleDayView';
import React, { useMemo, useState } from 'react';
import { PreServicePlaylistSelect, PostServicePlaylistSelect } from '../components/PreServicePlaylistSelect';
import { useAppStore, generateId } from '../state/store';
import { useEngines } from '../state/engines';
import { KeyPickerModal } from '../components/KeyPickerModal';
import { ProPresenterServiceModal } from '../components/ProPresenterServiceModal';
import { formatTime12h, parseTime, dayName, formatDateLong, todayISO } from '../lib/format';
import type { KeyName, ServiceInstance, WeeklyPatternEntry } from '@shared/types';
import { resolveServiceFirstSongKey, resolveServiceLastSongTrackId, effectiveDuration } from '@shared/types';
import { keyColor, displayKey } from '@shared/music';
import { InfoTip } from '../components/InfoTip';
import { Toggle } from '../components/Toggle';

export function ScheduleView() {
  const services = useAppStore(s => s.config.services);
  const playlists = useAppStore(s => s.config.playlists);
  const weeklyPattern = useAppStore(s => s.config.weeklyPattern);
  const weeklyPatternMode = useAppStore(s => s.config.weeklyPatternMode);
  const actionSequences = useAppStore(s => s.config.actionSequences ?? []);
  const upsertService = useAppStore(s => s.upsertService);
  const updateConfig = useAppStore(s => s.updateConfig);
  const generateServicesFromPattern = useAppStore(s => s.generateServicesFromPattern);
  const { controller, audio } = useEngines();
  const armService = useAppStore(s => s.armService);
  // Weekly edits that also apply to an upcoming service that's already
  // armed: held here until the operator says whether to update it (which
  // re-plans its music) or leave it as it is.
  const [armedPending, setArmedPending] = useState<{ ids: string[]; carry: Partial<ServiceInstance> } | null>(null);
  // Delete via controller so a running service's audio fades out instead of
  // hard-cutting when the user removes it (or hits Clear all).
  const deleteService = (id: string) => controller.deleteServiceWithFade(id);

  const [keyEditingServiceId, setKeyEditingServiceId] = useState<string | null>(null);
  // List (cards, for editing) or Day (timeline). Remembered.
  const scheduleMode = useAppStore(s => s.config.ui?.scheduleView ?? 'day');
  const setScheduleMode = (m: 'list' | 'day') => updateConfig({ ui: { ...useAppStore.getState().config.ui, scheduleView: m } });
  const [generateMsg, setGenerateMsg] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [ppPatternModalId, setPpPatternModalId] = useState<string | null>(null);
  // Pattern row's settings open in a modal (matches the materialized
  // service card's gear UX). One row's modal open at a time; closing
  // returns to null.
  const [patternSettingsId, setPatternSettingsId] = useState<string | null>(null);
  // Day view: the service whose settings pop-up is open.
  const [dayEditId, setDayEditId] = useState<string | null>(null);
  // List view (new look): one day at a time, picked from the week strip.
  const [pickedDate, setPickedDate] = useState<string | null>(null);

  // Group services by date — show next 14 days
  const upcoming = useMemo(() => {
    const today = todayISO();
    const sorted = [...services]
      .filter(s => s.date >= today)
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
    const groups: Record<string, ServiceInstance[]> = {};
    for (const svc of sorted) {
      groups[svc.date] = groups[svc.date] || [];
      groups[svc.date].push(svc);
    }
    return groups;
  }, [services]);

  // Count of all upcoming (today and forward) services — controls whether the
  // Clear-all button is enabled and what its label says.
  const upcomingCount = useMemo(() => {
    const today = todayISO();
    return services.filter(s => s.date >= today).length;
  }, [services]);

  const onClearAll = () => {
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      window.setTimeout(() => setConfirmClearAll(false), 3000);
      return;
    }
    setConfirmClearAll(false);
    // Delete each upcoming service via the existing action so tombstones
    // are written and prevent the pattern generator from immediately
    // re-creating them.
    const today = todayISO();
    const ids = services.filter(s => s.date >= today).map(s => s.id);
    for (const id of ids) deleteService(id);
  };

  const onAddService = (date?: string) => {
    const today = todayISO();
    const newSvc: ServiceInstance = {
      id: generateId(),
      date: date ?? (pickedDate && pickedDate !== 'later' && pickedDate >= today ? pickedDate : today),
      startTime: '09:00',
      preServicePlaylistId: playlists.find(p => p.kind === 'pre')?.id,
      postServicePlaylistId: playlists.find(p => p.kind === 'post')?.id,
      firstSongKey: undefined,
      setlist: [],
      autoStartTargetSec: useAppStore.getState().config.defaults.autoStartTargetSec,
      status: 'scheduled',
    };
    upsertService(newSvc);
  };

  const editingService = services.find(s => s.id === keyEditingServiceId);

  const onAddPatternRow = (dayOfWeek: number) => {
    // 9:00 AM, or the next free hour if that day already has one then.
    const taken = new Set(weeklyPattern.filter(p => p.dayOfWeek === dayOfWeek).map(p => p.startTime));
    let hour = 9;
    while (hour < 23 && taken.has(`${String(hour).padStart(2, '0')}:00`)) hour++;
    const newRow: WeeklyPatternEntry = {
      id: generateId(),
      dayOfWeek,
      startTime: `${String(hour).padStart(2, '0')}:00`,
      preServicePlaylistId: playlists.find(p => p.kind === 'pre')?.id,
      postServicePlaylistId: playlists.find(p => p.kind === 'post')?.id,
      enabled: true,
    };
    updateConfig({ weeklyPattern: [...weeklyPattern, newRow] });
    refillFromPattern();
  };

  // Upcoming services that came from a weekly row: same weekday and start
  // time, not armed or playing yet. "Saturday always matches Saturday", so
  // changing the weekly row changes these too. Special events (dates that
  // don't match a weekly row) are never touched.
  const servicesFromRow = (row: WeeklyPatternEntry) => {
    const today = todayISO();
    return useAppStore.getState().config.services.filter(svc =>
      svc.date >= today
      && svc.status === 'scheduled'
      && !svc.isRehearsal
      && new Date(svc.date + 'T00:00:00').getDay() === row.dayOfWeek
      && svc.startTime === row.startTime);
  };
  // Removing services because their weekly row changed: no "deleted"
  // marker, so turning the row back on brings them back.
  const dropServices = (ids: string[]) => {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    updateConfig({ services: useAppStore.getState().config.services.filter(x => !drop.has(x.id)) });
  };
  const refillFromPattern = () => {
    if (useAppStore.getState().config.weeklyPatternMode !== 'auto_rotate') return;
    const days = Math.max(1, Math.min(60, useAppStore.getState().config.defaults.autoScheduleDaysAhead ?? 2));
    window.setTimeout(() => generateServicesFromPattern(days), 0);
  };

  // Copy a weekly time, with everything set on it, to other days (or the
  // same day at another time).
  const onDuplicatePatternRow = (row: WeeklyPatternEntry, days: number[], startTime: string) => {
    const copies: WeeklyPatternEntry[] = days.map(d => ({
      ...row,
      id: generateId(),
      dayOfWeek: d,
      startTime,
      name: row.name && d === row.dayOfWeek ? `${row.name} (copy)` : row.name,
    }));
    if (copies.length === 0) return;
    updateConfig({ weeklyPattern: [...weeklyPattern, ...copies] });
    refillFromPattern();
  };

  const onRemovePatternRow = (id: string) => {
    const row = weeklyPattern.find(p => p.id === id);
    updateConfig({ weeklyPattern: weeklyPattern.filter(p => p.id !== id) });
    if (row) dropServices(servicesFromRow(row).map(x => x.id));
  };

  const onUpdatePatternRow = (id: string, patch: Partial<WeeklyPatternEntry>) => {
    const row = weeklyPattern.find(p => p.id === id);
    updateConfig({
      weeklyPattern: weeklyPattern.map(p => p.id === id ? { ...p, ...patch } : p),
    });
    if (!row) return;
    const next = { ...row, ...patch };
    // Turned off, or moved to another day: its upcoming services go, and
    // (if still on) the new day's are made fresh.
    if (!next.enabled || next.dayOfWeek !== row.dayOfWeek) {
      dropServices(servicesFromRow(row).map(x => x.id));
      refillFromPattern();
      return;
    }
    if (!row.enabled && next.enabled) { refillFromPattern(); return; }
    const carry: Partial<ServiceInstance> = {};
    if ('name' in patch) carry.name = next.name;
    if ('startTime' in patch) carry.startTime = next.startTime;
    if ('preServicePlaylistId' in patch) carry.preServicePlaylistId = next.preServicePlaylistId;
    if ('spotifyPlaylistId' in patch) { carry.spotifyPlaylistId = next.spotifyPlaylistId; carry.spotifyPlaylistName = next.spotifyPlaylistName; }
    if ('postServicePlaylistId' in patch) carry.postServicePlaylistId = next.postServicePlaylistId;
    if ('autoStartTargetSec' in patch) carry.autoStartTargetSec = next.autoStartTargetSec ?? useAppStore.getState().config.defaults.autoStartTargetSec;
    if ('disablePadBridge' in patch) carry.disablePadBridge = next.disablePadBridge;
    if ('proPresenterOverride' in patch) carry.proPresenterOverride = next.proPresenterOverride;
    if ('preActionSequenceIdOverride' in patch) carry.preActionSequenceIdOverride = next.preActionSequenceIdOverride;
    if ('postActionSequenceIdOverride' in patch) carry.postActionSequenceIdOverride = next.postActionSequenceIdOverride;
    if (Object.keys(carry).length === 0) return;
    for (const svc of servicesFromRow(row)) upsertService({ ...svc, ...carry });
    // Already armed (but not playing yet): ask before changing it.
    const st = useAppStore.getState();
    const playing = st.currentRunway && st.currentRunway.phase !== 'queued' ? st.currentRunway.serviceId : null;
    const armed = st.config.services.filter(svc =>
      svc.status === 'queued' && svc.id !== playing && !svc.isRehearsal
      && new Date(svc.date + 'T00:00:00').getDay() === row.dayOfWeek
      && svc.startTime === row.startTime);
    if (armed.length) {
      setArmedPending(prev => ({
        ids: [...new Set([...(prev?.ids ?? []), ...armed.map(x => x.id)])],
        carry: { ...(prev?.carry ?? {}), ...carry },
      }));
    }
  };

  const applyArmedPending = async () => {
    const p = armedPending;
    setArmedPending(null);
    if (!p) return;
    for (const id of p.ids) {
      const svc = useAppStore.getState().config.services.find(x => x.id === id);
      if (!svc || svc.status === 'live' || svc.status === 'completed') continue;
      upsertService({ ...svc, ...p.carry });
      // The armed runway: re-plan it with the new settings.
      const rw = useAppStore.getState().currentRunway;
      if (rw?.serviceId === id && rw.phase === 'queued') {
        const res = await armService(id, (fp) => audio.loadBuffer(fp).then(() => undefined));
        if (!res.ok) setGenerateMsg(`Couldn’t re-arm ${svc.name || 'the service'}: ${res.reason ?? 'unknown'}`);
      }
    }
  };

  const armedList = armedPending
    ? armedPending.ids.map(id => services.find(x => x.id === id)).filter((x): x is ServiceInstance => !!x)
    : [];
  const armedPendingBanner = armedList.length ? (
    <div className="sched-armed-ask">
      <div>
        <strong>Already armed:</strong>{' '}
        {armedList.map(x => `${x.name || 'Service'} (${formatTime12h(parseTime(x.startTime))}${x.date === todayISO() ? ' today' : `, ${formatDateLong(x.date)}`})`).join(', ')}.
        {' '}Update {armedList.length === 1 ? 'it' : 'them'} with this change too? Runway re-plans the music for the new settings.
      </div>
      <div className="sched-armed-ask-btns">
        <button type="button" className="btn-primary" onClick={() => void applyArmedPending()}>Update {armedList.length === 1 ? 'it' : 'them'}</button>
        <button type="button" className="btn-secondary" onClick={() => setArmedPending(null)}>Keep as is</button>
      </div>
    </div>
  ) : null;

  const runGenerate = (
    days: number,
    windowLabel: string,
    opts?: { respectTombstones?: boolean },
  ) => {
    const added = generateServicesFromPattern(days, opts);
    setGenerateMsg(
      added === 0
        ? `No new services. ${windowLabel} is already scheduled.`
        : `Created ${added} service${added === 1 ? '' : 's'}.`,
    );
    window.setTimeout(() => setGenerateMsg(null), 4000);
  };
  // Recurring mode's automatic generation respects tombstones (so deleting
  // tomorrow's service doesn't immediately get re-created).
  // Recurring's manual button overrides tombstones so a previously-deleted
  // service can be restored on demand. Generates today only.
  const onGenerateRecurring = () => runGenerate(1, "today's services", { respectTombstones: false });
  // Manual Load buttons explicitly override tombstones — the operator is
  // clearly asking for those services back. Tombstones for the loaded window
  // are dropped inside generateServicesFromPattern.
  const onLoadToday = () => runGenerate(1, "today's services", { respectTombstones: false });
  const onLoadThisWeek = () => runGenerate(7, 'the next 7 days', { respectTombstones: false });
  const onLoadFourWeeks = () => runGenerate(28, 'the next 4 weeks', { respectTombstones: false });

  return (
    <div className="schedule-view">
      <div className="sched-content">

        <section className="sched-section sched-pattern-section">
          {armedPendingBanner}
          <div className="sched-section-header">
            <div>
              <div className="sched-section-title">
                Every week
                <InfoTip>
                  Your regular service times. Each day matches the same day
                  every week: change Saturday here and every upcoming Saturday
                  follows. Use Special event for a one-off date.
                  {weeklyPatternMode === 'auto_rotate'
                    ? ' Automatic: the next days’ services appear on their own.'
                    : ' Manual: services appear only when you click a Load button.'}
                </InfoTip>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
              {generateMsg && (
                <span style={{ color: 'var(--text-dim)', fontSize: 13 }}>{generateMsg}</span>
              )}
              <div className="runway-view-switch" role="group" aria-label="How weekly times become services">
                <button type="button" className={weeklyPatternMode === 'auto_rotate' ? 'on' : ''}
                  onClick={() => updateConfig({ weeklyPatternMode: 'auto_rotate' })}
                  title="Runway adds each week's services on its own">Automatic</button>
                <button type="button" className={weeklyPatternMode === 'manual' ? 'on' : ''}
                  onClick={() => updateConfig({ weeklyPatternMode: 'manual' })}
                  title="Services are only added when you press a Load button">Manual</button>
              </div>
              {weeklyPatternMode === 'auto_rotate' ? (
                <button className="btn-secondary" onClick={onGenerateRecurring}>
                  Generate today
                </button>
              ) : (
                <>
                  <button className="btn-secondary" onClick={onLoadToday}>
                    Load today
                  </button>
                  <button className="btn-secondary" onClick={onLoadThisWeek}>
                    Load this week
                  </button>
                  <button className="btn-secondary" onClick={onLoadFourWeeks}>
                    Load next 4 weeks
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="wk-card">
            {weeklyPattern.length === 0 && (
              <div className="wk-empty">No weekly times yet. Add the times you meet every week and Runway schedules them for you.</div>
            )}
            {[0, 1, 2, 3, 4, 5, 6].map(d => {
              const rows = weeklyPattern
                .filter(p => p.dayOfWeek === d)
                .slice()
                .sort((x, y) => x.startTime.localeCompare(y.startTime));
              if (rows.length === 0) return null;
              return (
                <div key={d} className="wk-day">
                  <div className="wk-day-name">
                    <strong>{dayName(d)}</strong>
                    <span>{rows.filter(r => r.enabled).length === rows.length
                      ? `${rows.length} service${rows.length === 1 ? '' : 's'}`
                      : rows.some(r => r.enabled)
                        ? `${rows.filter(r => r.enabled).length} of ${rows.length} on`
                        : 'Off'}</span>
                  </div>
                  <div className="wk-rows">
                    {rows.map(p => (
                      <WeeklyRow
                        key={p.id}
                        row={p}
                        onUpdate={patch => onUpdatePatternRow(p.id, patch)}
                        onRemove={() => onRemovePatternRow(p.id)}
                        onEdit={() => setPatternSettingsId(p.id)}
                        onDuplicate={(days, time) => onDuplicatePatternRow(p, days, time)}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
            <div className="wk-add">
              <span>Add a weekly time</span>
              {[0, 1, 2, 3, 4, 5, 6].map(d => (
                <button key={d} type="button" className="wk-add-day" onClick={() => onAddPatternRow(d)} title={`Add a service every ${dayName(d)}`}>
                  + {dayName(d).slice(0, 3)}
                </button>
              ))}
            </div>
          </div>
        </section>
        <section className="sched-section">
          <div className="sched-section-header">
            <div>
              <div className="sched-section-title">Coming up<InfoTip>The actual services for the next days: your weekly times plus any special events. Each one sets its own first-song key, since songs change week to week.</InfoTip></div>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {upcomingCount > 0 && (
                <button
                  className={`btn-secondary ${confirmClearAll ? 'btn-confirm-danger' : ''}`}
                  onClick={onClearAll}
                  title="Delete every upcoming service. The weekly pattern won't add them back."
                >
                  {confirmClearAll
                    ? `Click again to clear (${upcomingCount})`
                    : `Clear all (${upcomingCount})`}
                </button>
              )}
              <div className="runway-view-switch" role="group" aria-label="Schedule view">
                {(['day', 'list'] as const).map(m => (
                  <button key={m} type="button" className={scheduleMode === m ? 'on' : ''} onClick={() => setScheduleMode(m)}>
                    {m === 'list' ? 'List' : 'Day'}
                  </button>
                ))}
              </div>
              <button className="btn-secondary" onClick={() => onAddService()} title="A one-off service on a specific date, like Christmas Eve">+ Special event</button>
            </div>
          </div>

          {scheduleMode === 'day' ? (
            <>
              <ScheduleDayView onEdit={setDayEditId} onEditKey={setKeyEditingServiceId} />
              {(() => {
                const svc = dayEditId ? services.find(x => x.id === dayEditId) : undefined;
                if (!svc) return null;
                return (
                  <ServiceCard
                    key={svc.id}
                    settingsOnly
                    onCloseSettings={() => setDayEditId(null)}
                    service={svc}
                    onEditKey={() => setKeyEditingServiceId(svc.id)}
                    onUpdate={patch => upsertService({ ...svc, ...patch })}
                    onDelete={() => { setDayEditId(null); deleteService(svc.id); }}
                  />
                );
              })()}
            </>
          ) : (() => {
            const today = todayISO();
            const addDays = (iso: string, n: number) => {
              const d = new Date(iso + 'T00:00:00'); d.setDate(d.getDate() + n);
              const p2 = (x: number) => String(x).padStart(2, '0');
              return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
            };
            const week = Array.from({ length: 7 }, (_, i) => addDays(today, i));
            const laterDates = Object.keys(upcoming).filter(d => d > week[6]);
            const firstWithServices = Object.keys(upcoming)[0];
            const sel = pickedDate && (pickedDate === 'later' || pickedDate >= today) ? pickedDate
              : firstWithServices && firstWithServices <= week[6] ? firstWithServices
              : firstWithServices ? 'later' : today;
            const dayList = sel === 'later'
              ? laterDates.flatMap(d => upcoming[d])
              : (upcoming[sel] ?? []);
            const relLabel = (d: string) => d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : null;
            const eyebrow = sel === 'later' ? 'Later' : [relLabel(sel), formatDateLong(sel)].filter(Boolean).join(' · ');
            return (
              <>
                <div className="sched-a-week" role="tablist" aria-label="Days">
                  {week.map(d => {
                    const n = upcoming[d]?.length ?? 0;
                    const dt = new Date(d + 'T00:00:00');
                    return (
                      <button key={d} type="button" role="tab" aria-selected={sel === d}
                        className={`sched-a-day ${sel === d ? 'on' : ''}`} onClick={() => setPickedDate(d)}>
                        <span className="dow">{d === today ? 'Today' : dt.toLocaleDateString([], { weekday: 'short' })}</span>
                        <span className="num">{dt.getDate()}</span>
                        <span className={`cnt ${n ? 'has' : ''}`}>{n ? `${n} service${n === 1 ? '' : 's'}` : (() => {
                          const w = weeklyPattern.filter(p => p.enabled && p.dayOfWeek === dt.getDay()).length;
                          return w ? `${w} weekly` : '—';
                        })()}</span>
                      </button>
                    );
                  })}
                  {laterDates.length > 0 && (
                    <button type="button" role="tab" aria-selected={sel === 'later'}
                      className={`sched-a-day ${sel === 'later' ? 'on' : ''}`} onClick={() => setPickedDate('later')}>
                      <span className="dow">Later</span>
                      <span className="num">+</span>
                      <span className="cnt has">{laterDates.reduce((t, d) => t + upcoming[d].length, 0)} more</span>
                    </button>
                  )}
                </div>
                <div className="sched-a-dayhead">
                  <div className="sched-a-eyebrow">{eyebrow}</div>
                  <div className="sched-a-title">{dayList.length > 0 ? `${dayList.length} service${dayList.length === 1 ? '' : 's'}` : (() => {
                    const w = sel === 'later' ? 0 : weeklyPattern.filter(p => p.enabled && p.dayOfWeek === new Date(sel + 'T00:00:00').getDay()).length;
                    return w ? `${w} weekly service${w === 1 ? '' : 's'}` : 'No services';
                  })()}</div>
                </div>
                {dayList.length === 0 ? (
                  (() => {
                    // A day the weekly schedule covers but that isn't made yet.
                    const dow = sel === 'later' ? -1 : new Date(sel + 'T00:00:00').getDay();
                    const due = weeklyPattern
                      .filter(p => p.enabled && p.dayOfWeek === dow)
                      .sort((x, y) => x.startTime.localeCompare(y.startTime));
                    if (due.length > 0) {
                      return (
                        <div className="sched-a-empty sched-a-due">
                          <div className="sched-a-due-head">Every {dayName(dow)}</div>
                          {due.map(p => (
                            <div key={p.id} className="sched-a-due-row">
                              <strong>{formatTime12h(parseTime(p.startTime))}</strong>
                              <span>{p.name || playlists.find(pl => pl.id === p.preServicePlaylistId)?.name || (p.spotifyPlaylistName ? `${p.spotifyPlaylistName} · Spotify` : 'No playlist')}</span>
                            </div>
                          ))}
                          <div className="sched-a-due-note">
                            {weeklyPatternMode === 'auto_rotate'
                              ? 'Shows up here on its own a day or two before, ready to set the key.'
                              : 'Press Load this week under Every week to schedule it.'}
                          </div>
                          <button className="btn-secondary" onClick={() => onAddService(sel)}>+ Special event on this day</button>
                        </div>
                      );
                    }
                    return (
                      <div className="sched-a-empty">
                        Nothing scheduled{sel === 'later' ? ' later' : ' on this day'}.
                        {sel !== 'later' && <button className="btn-secondary" onClick={() => onAddService(sel)}>+ Special event on this day</button>}
                      </div>
                    );
                  })()
                ) : dayList.map(svc => (
                  <div key={svc.id} data-service-id={svc.id}>
                    {sel === 'later' && <div className="sched-a-later-date">{formatDateLong(svc.date)}</div>}
                    <ServiceCard
                      service={svc}
                      onEditKey={() => setKeyEditingServiceId(svc.id)}
                      onUpdate={patch => upsertService({ ...svc, ...patch })}
                      onDelete={() => deleteService(svc.id)}
                      onDuplicate={(date, startTime) => {
                        upsertService({
                          ...svc,
                          id: generateId(),
                          name: svc.name && date === svc.date ? `${svc.name} (copy)` : svc.name,
                          date,
                          startTime,
                          status: 'scheduled',
                          calculatedStartTime: undefined,
                          isRehearsal: undefined,
                        });
                        setPickedDate(date);
                      }}
                    />
                  </div>
                ))}
              </>
            );
          })()}
        </section>


      </div>

      {ppPatternModalId && (() => {
        const row = weeklyPattern.find(p => p.id === ppPatternModalId);
        if (!row) return null;
        return (
          <ProPresenterServiceModal
            title={row.name || `${dayName(row.dayOfWeek)} pattern`}
            subtitle={`${dayName(row.dayOfWeek)} · ${row.startTime}`}
            override={row.proPresenterOverride}
            onClose={() => setPpPatternModalId(null)}
            onSave={(override) => onUpdatePatternRow(row.id, { proPresenterOverride: override })}
          />
        );
      })()}

      {patternSettingsId && (() => {
        const row = weeklyPattern.find(p => p.id === patternSettingsId);
        if (!row) return null;
        const defaultLeadMin = Math.round(
          (useAppStore.getState().config.defaults.autoStartTargetSec ?? 900) / 60,
        );
        const leadMin = row.autoStartTargetSec !== undefined
          ? Math.round(row.autoStartTargetSec / 60)
          : null;
        const INHERIT_PAT = '__inherit__';
        const NONE_PAT = '__none__';
        const renderPatternAction = (kind: 'pre' | 'post') => {
          const playlistId = kind === 'pre' ? row.preServicePlaylistId : row.postServicePlaylistId;
          const inheritedFrom = playlistId
            ? playlists.find(pl => pl.id === playlistId)
            : undefined;
          const inheritedSeqId = inheritedFrom?.actionSequenceId;
          const inheritedSeqName = inheritedSeqId
            ? actionSequences.find(s => s.id === inheritedSeqId)?.name
            : undefined;
          const stored = kind === 'pre' ? row.preActionSequenceIdOverride : row.postActionSequenceIdOverride;
          const currentValue = stored === undefined ? INHERIT_PAT : stored === '' ? NONE_PAT : stored;
          const onPick = (raw: string) => {
            const next = raw === INHERIT_PAT ? undefined : raw === NONE_PAT ? '' : raw;
            if (kind === 'pre') onUpdatePatternRow(row.id, { preActionSequenceIdOverride: next });
            else onUpdatePatternRow(row.id, { postActionSequenceIdOverride: next });
          };
          return (
            <select
              className="select"
              value={currentValue}
              onChange={e => onPick(e.target.value)}
              disabled={!playlistId && !inheritedSeqId}
            >
              <option value={INHERIT_PAT}>Inherit{inheritedSeqName ? ` (${inheritedSeqName})` : ''}</option>
              <option value={NONE_PAT}>— No actions —</option>
              {actionSequences.length > 0 && (
                <optgroup label="Override with">
                  {actionSequences.map(s => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </optgroup>
              )}
            </select>
          );
        };
        return (
          <div className="settings-modal-backdrop" onClick={() => setPatternSettingsId(null)}>
            <div className="settings-modal" onClick={e => e.stopPropagation()}>
              <div className="settings-modal-header">
                <div>
                  <div className="settings-modal-title">{row.name || `${dayName(row.dayOfWeek)} pattern`} · settings</div>
                  <div className="settings-modal-sub">{dayName(row.dayOfWeek)} · {row.startTime}</div>
                </div>
                <button className="settings-modal-close" onClick={() => setPatternSettingsId(null)} aria-label="Close settings">×</button>
              </div>
              <div className="service-card-body settings-modal-body">
                {armedPendingBanner}
                <div className="service-field">
                  <span className="service-field-label">Pre-service playlist</span>
                  <PreServicePlaylistSelect
                    value={row}
                    onChange={patch => onUpdatePatternRow(row.id, patch)}
                  />
                </div>
                <div className="service-field">
                  <span className="service-field-label">Post-service playlist</span>
                  <PostServicePlaylistSelect
                    value={row.postServicePlaylistId}
                    onChange={v => onUpdatePatternRow(row.id, { postServicePlaylistId: v })}
                  />
                </div>
                <div className="service-field">
                  <span className="service-field-label">Pre-service action sequence</span>
                  {renderPatternAction('pre')}
                </div>
                <div className="service-field">
                  <span className="service-field-label">Post-service action sequence</span>
                  {renderPatternAction('post')}
                </div>
                <div className="service-field">
                  <span className="service-field-label">Auto-start target</span>
                  <div className="service-field-control">
                    <input
                      type="number"
                      min={0}
                      max={240}
                      step={1}
                      value={leadMin ?? ''}
                      placeholder={String(defaultLeadMin)}
                      onChange={e => {
                        const v = e.target.value;
                        if (v === '') {
                          onUpdatePatternRow(row.id, { autoStartTargetSec: undefined });
                        } else {
                          const mins = Math.max(0, Math.min(240, +e.target.value || 0));
                          onUpdatePatternRow(row.id, { autoStartTargetSec: mins * 60 });
                        }
                      }}
                      style={{ flex: 1, minWidth: 0, background: 'transparent', border: 'none', color: 'var(--text)', padding: 0, fontFamily: 'inherit', fontSize: 14 }}
                    />
                    <span style={{ color: 'var(--text-dim)', fontSize: 11, letterSpacing: '0.04em' }}>MIN BEFORE</span>
                  </div>
                </div>
                <div className="service-field">
                  <span className="service-field-label">Pad bridge</span>
                  <label
                    className="service-field-control"
                    style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}
                    title="Off: music fades out at service start, no pad."
                  >
                    <input
                      type="checkbox"
                      checked={!row.disablePadBridge}
                      onChange={e => onUpdatePatternRow(row.id, { disablePadBridge: !e.target.checked || undefined })}
                      style={{ accentColor: 'var(--accent)', margin: 0 }}
                    />
                    <span style={{ color: row.disablePadBridge ? 'var(--text-faint)' : 'var(--text)', fontSize: 14 }}>
                      {row.disablePadBridge ? 'Off' : 'On'}
                    </span>
                  </label>
                </div>
                <div className="service-field service-field-pp" style={{ gridColumn: '1 / -1' }}>
                  <span className="service-field-label">ProPresenter</span>
                  <button
                    className={`btn-secondary ${row.proPresenterOverride ? 'btn-active' : ''}`}
                    onClick={() => setPpPatternModalId(row.id)}
                    style={{ justifySelf: 'start' }}
                  >
                    ProPresenter setup{row.proPresenterOverride ? ' ●' : ''}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      <KeyPickerModal
        open={keyEditingServiceId !== null}
        selected={editingService?.firstSongKey}
        onSelect={(k) => {
          if (editingService) upsertService({ ...editingService, firstSongKey: k ?? undefined, firstSongKeyManual: k ? true : undefined });
        }}
        onClose={() => setKeyEditingServiceId(null)}
      />
    </div>
  );
}

function ServiceCard({ service, onEditKey, onUpdate, onDelete, onDuplicate, settingsOnly, onCloseSettings }: {
  service: ServiceInstance;
  onEditKey: () => void;
  onUpdate: (patch: Partial<ServiceInstance>) => void;
  onDelete: () => void;
  onDuplicate?: (date: string, startTime: string) => void;
  /** Day view: show only this service's settings pop-up, already open. */
  settingsOnly?: boolean;
  onCloseSettings?: () => void;
}) {
  const [dupOpen, setDupOpen] = useState(false);
  const weeklyPattern = useAppStore(s => s.config.weeklyPattern);
  const playlists = useAppStore(s => s.config.playlists);
  const tracks = useAppStore(s => s.config.tracks);
  const allServices = useAppStore(s => s.config.services);
  const actionSequences = useAppStore(s => s.config.actionSequences ?? []);
  const isLive = service.status === 'live';

  // Resolve effective key + pin via the inheritance chain (later services on
  // the same date inherit from the first service of that date).
  const keyResolved = resolveServiceFirstSongKey(service, allServices);
  const pinResolved = resolveServiceLastSongTrackId(service, allServices);
  const effectiveKey = keyResolved.value;
  // Spotify music: the imported playlist's songs and their keys (Last song picker).
  const spotifyCache = useAppStore(s => s.config.spotify?.playlistCache);
  const spotifyEdits = useAppStore(s => s.config.spotify?.trackEdits);
  const effectivePin = pinResolved.value;
  const keyInheritFrom = keyResolved.inheritedFrom;
  const pinInheritFrom = pinResolved.inheritedFrom;

  // Tracks that could anchor this service: present in the service's
  // pre-service playlist AND tagged in the resolved key. Filtering by
  // playlist membership keeps the dropdown honest — library tracks
  // removed from this playlist no longer show as pin candidates.
  const tracksInKey = useMemo(() => {
    if (!effectiveKey) return [];
    const playlist = service.preServicePlaylistId
      ? playlists.find(p => p.id === service.preServicePlaylistId)
      : undefined;
    if (!playlist) return [];
    const inPlaylist = new Set(playlist.trackIds);
    return tracks
      .filter(t => inPlaylist.has(t.id) && t.key === effectiveKey)
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [tracks, effectiveKey, playlists, service.preServicePlaylistId]);

  // If a pin points to a track that's no longer in this playlist (or got
  // removed from the library), surface it explicitly so the dropdown
  // doesn't silently snap to "Auto" — the user can see what's stuck and
  // pick a fresh option.
  const stalePinTrack = useMemo(() => {
    if (!effectivePin) return null;
    if (tracksInKey.some(t => t.id === effectivePin)) return null;
    return tracks.find(t => t.id === effectivePin) ?? null;
  }, [effectivePin, tracksInKey, tracks]);

  const inheritHint = (from: ServiceInstance) => {
    const sec = parseTime(from.startTime);
    return `Matching ${formatTime12h(sec)}`;
  };

  const minutesUntil = (() => {
    const target = new Date(`${service.date}T${service.startTime}:00`).getTime();
    const diff = target - Date.now();
    if (diff < 0) return null;
    const min = Math.floor(diff / 60000);
    const h = Math.floor(min / 60);
    return h > 0 ? `T-${h}h ${min % 60}m` : `T-${min}m`;
  })();

  const [ppModalOpen, setPpModalOpen] = useState(false);
  // Gear-expanded state: when false, only the First song's key field
  // shows in the card body. All other fields (last song, playlists,
  // auto-start, pad bridge, action sequences, ProPresenter setup) live
  // behind the ⚙ gear button so the schedule reads as a clean roster of
  // (time, key) by default. The weekly pattern row is the source of
  // truth for the rest; the gear lets you override per-occurrence when
  // needed.
  const [settingsOpen, setSettingsOpenRaw] = useState(!!settingsOnly);
  const setSettingsOpen = (open: boolean) => { setSettingsOpenRaw(open); if (!open) onCloseSettings?.(); };
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editingTime, setEditingTime] = useState(false);
  const keyMode = useAppStore(s => s.config.defaults.keyDisplayMode ?? 'sharp');

  return (
    <div className={settingsOnly ? 'service-card-settings-only' : `service-card ${isLive ? 'live' : ''} ${settingsOpen ? 'settings-open' : ''}`}>
      {!settingsOnly && (() => {
        const cfgAll = useAppStore.getState().config;
        const lead = Math.max(0, service.autoStartTargetSec);
        const fmtMin = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
        const spotifyName = (id: string) => cfgAll.spotify?.playlistCache?.[id]?.name ?? 'Spotify playlist';
        const prePl = service.preServicePlaylistId ? playlists.find(p => p.id === service.preServicePlaylistId) : undefined;
        const preName = service.spotifyPlaylistId
          ? `${service.spotifyPlaylistName ?? spotifyName(service.spotifyPlaylistId)} · Spotify`
          : prePl?.name;
        const postId = service.postServicePlaylistId;
        const postName = !postId ? undefined
          : postId.startsWith('spotify:') ? `${spotifyName(postId.slice(8))} · Spotify`
          : playlists.find(p => p.id === postId)?.name;
        const postSeqId = service.postActionSequenceIdOverride !== undefined
          ? service.postActionSequenceIdOverride
          : postId?.startsWith('spotify:')
            ? cfgAll.spotify?.playlistSettings?.[postId.slice(8)]?.actionSequenceId
            : playlists.find(p => p.id === postId)?.actionSequenceId;
        const postSeqName = postSeqId ? actionSequences.find(a => a.id === postSeqId)?.name : undefined;

        // Readiness (display only).
        const preTotal = service.spotifyPlaylistId
          ? (cfgAll.spotify?.playlistCache?.[service.spotifyPlaylistId]?.tracks ?? []).reduce((t, x) => t + x.durationMs / 1000, 0)
          : (prePl?.trackIds ?? []).reduce((t, id) => { const tr = tracks.find(x => x.id === id); return t + (tr ? effectiveDuration(tr) : 0); }, 0);
        const repeat = cfgAll.defaults.repeatToFill ?? true;
        const checks: { text: string; tone: 'ok' | 'warn' | 'off' }[] = [];
        if (!preName) checks.push({ text: 'No pre-service playlist', tone: 'warn' });
        else if (lead > 0 && preTotal >= lead) checks.push({ text: `Playlist fills ${fmtMin(lead)}`, tone: 'ok' });
        else if (lead > 0 && repeat) checks.push({ text: `Playlist repeats to fill ${fmtMin(lead)}`, tone: 'ok' });
        else if (lead > 0) checks.push({ text: `Playlist is ${fmtMin(lead - preTotal)} short, so music starts later`, tone: 'warn' });
        if (effectiveKey) {
          checks.push({ text: keyInheritFrom ? `Lands in ${effectiveKey} (${inheritHint(keyInheritFrom).toLowerCase()})` : `Lands in ${effectiveKey}`, tone: 'ok' });
          const hasPad = (cfgAll.pads ?? []).some(pd => pd.key === effectiveKey);
          checks.push({ text: hasPad ? `Pad for ${effectiveKey}` : `No pad for ${effectiveKey}`, tone: hasPad ? 'ok' : 'warn' });
        } else {
          checks.push({ text: 'No first-song key yet', tone: 'warn' });
        }
        const pp = cfgAll.proPresenterSync;
        checks.push(pp?.enabled && pp.timerUuid
          ? { text: 'ProPresenter countdown', tone: 'ok' }
          : { text: 'ProPresenter countdown off', tone: 'off' });

        const startMs = new Date(`${service.date}T${service.startTime}:00`).getTime();
        const musicMs = startMs - lead * 1000;
        const now = Date.now();
        const until = (ms: number) => {
          const min = Math.max(0, Math.floor((ms - now) / 60000));
          const h = Math.floor(min / 60), d = Math.floor(h / 24);
          return d >= 2 ? `${d} days` : h > 0 ? `${h}h ${min % 60}m` : `${min}m`;
        };
        const when = service.status === 'live' ? 'running now'
          : now < musicMs ? `music in ${until(musicMs)}`
          : now < startMs ? `service in ${until(startMs)}`
          : '';
        const statusLabel = service.status === 'queued' ? 'Armed' : service.status === 'live' ? 'Live' : service.status === 'completed' ? 'Done' : 'Scheduled';
        const musicPct = Math.max(45, Math.min(80, 40 + lead / 60));

        return (
          <>
            <div className="svc-a-top">
              <div className="svc-a-when">
                {editingTime ? (
                  <input
                    className="svc-a-time-input"
                    type="time"
                    autoFocus
                    defaultValue={service.startTime}
                    aria-label="Service start time"
                    onKeyDown={e => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      if (e.key === 'Escape') { (e.target as HTMLInputElement).value = service.startTime; setEditingTime(false); }
                    }}
                    onBlur={e => {
                      const v = e.target.value;
                      if (v && v !== service.startTime) onUpdate({ startTime: v, status: 'scheduled' });
                      setEditingTime(false);
                    }}
                  />
                ) : (
                  <button type="button" className="svc-a-time" onClick={() => setEditingTime(true)} title="Click to change the start time">
                    {formatTime12h(parseTime(service.startTime))}
                  </button>
                )}
                <input
                  className="svc-a-name"
                  type="text"
                  value={service.name ?? ''}
                  placeholder="Service name"
                  aria-label="Service name"
                  onChange={e => onUpdate({ name: e.target.value || undefined })}
                />
                {!service.isRehearsal && (() => {
                  const dow = new Date(service.date + 'T00:00:00').getDay();
                  const weekly = weeklyPattern.some(p => p.enabled && p.dayOfWeek === dow && p.startTime === service.startTime);
                  return weekly
                    ? <span className="svc-a-origin weekly" title="From your weekly schedule. Change it under Every week to change every week.">Every {dayName(dow)}</span>
                    : <span className="svc-a-origin special" title="A one-off service on this date only">Special event</span>;
                })()}
              </div>
              <div className="svc-a-info">
                <span className="svc-a-lbl">Before</span>
                <span className="svc-a-line">
                  <strong>{preName ?? 'No pre-service playlist'}</strong>
                  <button
                    type="button"
                    className={`svc-a-key ${effectiveKey ? '' : 'empty'}`}
                    style={effectiveKey ? { background: keyColor(effectiveKey).bg, color: keyColor(effectiveKey).fg } : undefined}
                    onClick={onEditKey}
                    title={keyInheritFrom ? 'Same key as the earlier service. Click to set this one’s own key' : 'First song’s key. Click to change'}
                  >{effectiveKey ? displayKey(effectiveKey, keyMode) : 'Set key'}</button>
                  {effectiveKey && <span className="svc-a-dim">lands in key</span>}
                </span>
                <span className="svc-a-lbl">After</span>
                <span className="svc-a-line">
                  <strong>{postName ?? 'No post-service playlist'}</strong>
                  {postName && <><span className="svc-a-dim">· actions:</span><span className={`svc-a-chip ${postSeqName ? 'seq' : ''}`}>{postSeqName ?? 'none'}</span></>}
                </span>
              </div>
              <div className="svc-a-side">
                <div className="svc-a-status">
                  <span className={`svc-a-pill ${service.status}`}>{statusLabel}</span>
                  {when && <span className="svc-a-until">{when}</span>}
                </div>
                <div className="svc-a-buttons">
                  <button type="button" className="btn-secondary" onClick={() => setSettingsOpen(true)} title="Time, name, playlists, actions, ProPresenter, pad bridge">Edit</button>
                  {onDuplicate && (
                    <button type="button" className="btn-secondary" onClick={() => setDupOpen(true)} title="Copy this service, with its playlists, key and actions, to another day or time">Duplicate</button>
                  )}
                  {(service.status === 'queued' || service.status === 'live') && (
                    <button type="button" className="btn-primary" onClick={() => useAppStore.getState().setView('live')}>Open Live</button>
                  )}
                  <button
                    type="button"
                    className={`svc-a-x ${confirmDelete ? 'confirm' : ''}`}
                    onClick={() => {
                      if (!confirmDelete) { setConfirmDelete(true); window.setTimeout(() => setConfirmDelete(false), 3000); return; }
                      onDelete();
                    }}
                    title="Remove this service"
                    aria-label="Remove service"
                  >{confirmDelete ? 'Remove?' : '×'}</button>
                </div>
              </div>
            </div>
            <div className="svc-a-bar" aria-hidden>
              <span className="music" style={{ width: `${musicPct}%` }}>{lead > 0 ? `Music ${fmtMin(lead)}` : 'Music'}</span>
              <span className="pad">Pad</span>
              <span className="svc">Service{postName ? ' · then post-service' : ''}</span>
            </div>
            <div className="svc-a-checks">
              {checks.map((c, i) => <span key={i} className={`svc-a-check ${c.tone}`}><i />{c.text}</span>)}
            </div>
          </>
        );
      })()}

      {dupOpen && onDuplicate && (
        <DuplicateServiceDialog
          service={service}
          allServices={allServices}
          onClose={() => setDupOpen(false)}
          onConfirm={(date, time) => { onDuplicate(date, time); setDupOpen(false); }}
        />
      )}

      {settingsOpen && (
      <div className="settings-modal-backdrop" onClick={() => setSettingsOpen(false)}>
      <div className="settings-modal" onClick={e => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div>
            <div className="settings-modal-title">{service.name || 'Service'} · settings</div>
            <div className="settings-modal-sub">{service.date} · {service.startTime}</div>
          </div>
          <button className="settings-modal-close" onClick={() => setSettingsOpen(false)} aria-label="Close settings">×</button>
        </div>
      <div className="service-card-body settings-modal-body">
        <div className="service-field">
          <span className="service-field-label">Name</span>
          <input
            className="select"
            type="text"
            value={service.name ?? ''}
            placeholder="Service name (e.g. “First Service”)"
            onChange={e => onUpdate({ name: e.target.value || undefined })}
          />
        </div>
        <div className="service-field">
          <span className="service-field-label">Date and start time</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="select"
              type="date"
              value={service.date}
              onChange={e => { if (e.target.value) onUpdate({ date: e.target.value, status: 'scheduled' }); }}
            />
            <input
              className="select"
              type="time"
              value={service.startTime}
              onChange={e => onUpdate({ startTime: e.target.value, status: 'scheduled' })}
            />
          </div>
        </div>

        {/* Row 1: Pre playlist | Post playlist
            Row 2: Pre action seq | Post action seq  (immediately under their playlists)
            Row 3: Last song | Auto-start target
            Row 4: Pad bridge | (empty)
            Row 5: ProPresenter (full width) */}
        <div className="service-field">
          <span className="service-field-label">Pre-service playlist</span>
          <PreServicePlaylistSelect value={service} onChange={patch => onUpdate(patch)} />
        </div>

        <div className="service-field">
          <span className="service-field-label">Post-service playlist</span>
          <PostServicePlaylistSelect
            value={service.postServicePlaylistId}
            onChange={v => onUpdate({ postServicePlaylistId: v })}
          />
        </div>

        {(() => {
          // Per-service action-sequence overrides. Rendered directly
          // under each playlist column (pre under pre, post under post)
          // via the 2-col grid's natural row flow.
          // Tri-state value: undefined = inherit, '' = explicit none,
          // any id = override.
          const INHERIT = '__inherit__';
          const NONE = '__none__';
          const renderActionRow = (kind: 'pre' | 'post') => {
            const playlistId = kind === 'pre' ? service.preServicePlaylistId : service.postServicePlaylistId;
            const inheritedFrom = playlistId
              ? playlists.find(p => p.id === playlistId)
              : undefined;
            const inheritedSeqId = inheritedFrom?.actionSequenceId;
            const inheritedSeqName = inheritedSeqId
              ? actionSequences.find(s => s.id === inheritedSeqId)?.name
              : undefined;
            const stored = kind === 'pre'
              ? (service.preActionSequenceIdOverride !== undefined
                  ? service.preActionSequenceIdOverride
                  : service.actionSequenceIdOverride) // legacy fallback
              : service.postActionSequenceIdOverride;
            const currentValue = stored === undefined ? INHERIT : stored === '' ? NONE : stored;
            const onPick = (raw: string) => {
              const next = raw === INHERIT ? undefined : raw === NONE ? '' : raw;
              // Clear the legacy single-field override on any explicit
              // pick — its presence would otherwise shadow the new
              // pre-specific value when the operator picks "Inherit".
              const legacyClear = service.actionSequenceIdOverride !== undefined
                ? { actionSequenceIdOverride: undefined }
                : {};
              if (kind === 'pre') onUpdate({ preActionSequenceIdOverride: next, ...legacyClear });
              else onUpdate({ postActionSequenceIdOverride: next, ...legacyClear });
            };
            return (
              <div className="service-field" key={kind}>
                <span className="service-field-label">{kind === 'pre' ? 'Pre' : 'Post'}-service action sequence</span>
                <select
                  className="select"
                  value={currentValue}
                  onChange={e => onPick(e.target.value)}
                  title={`Overrides any action sequence set on the ${kind}-service playlist for this service only.`}
                  disabled={!playlistId && !inheritedSeqId}
                >
                  <option value={INHERIT}>
                    Inherit from playlist{inheritedSeqName ? ` (${inheritedSeqName})` : ''}
                  </option>
                  <option value={NONE}>— No actions for this service —</option>
                  {actionSequences.length > 0 && (
                    <optgroup label="Override with">
                      {actionSequences.map(s => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            );
          };
          return <>{renderActionRow('pre')}{renderActionRow('post')}</>;
        })()}

        {service.spotifyPlaylistId && (() => {
          // Spotify playlist: pick the song the runway ends on. Songs in the
          // service's key are listed first.
          const pl = spotifyCache?.[service.spotifyPlaylistId];
          const songs = pl?.tracks ?? [];
          const keyOf = (uri: string) => spotifyEdits?.[uri]?.key;
          const seen = new Set<string>();
          const unique = songs.filter(t => (seen.has(t.uri) ? false : (seen.add(t.uri), true)));
          const inKey = effectiveKey ? unique.filter(t => keyOf(t.uri) === effectiveKey) : [];
          const others = unique.filter(t => !inKey.includes(t));
          const label = (t: typeof unique[number]) => `${t.title}${keyOf(t.uri) ? ` (${keyOf(t.uri)})` : ''}`;
          const pinned = service.spotifyLastSongUri;
          const stale = pinned && !unique.some(t => t.uri === pinned);
          return (
            <div className="service-field">
              <span className="service-field-label">Last song</span>
              <select
                className="select"
                value={pinned ?? ''}
                onChange={e => onUpdate({ spotifyLastSongUri: e.target.value || undefined })}
                title="The Spotify song the runway ends on at service start. Auto picks one in the service’s key."
              >
                <option value="">Auto{effectiveKey ? ` (a song in ${effectiveKey})` : ''}</option>
                {inKey.length > 0 && (
                  <optgroup label={`In ${effectiveKey}`}>
                    {inKey.map(t => <option key={t.uri} value={t.uri}>{label(t)}</option>)}
                  </optgroup>
                )}
                {others.length > 0 && (
                  <optgroup label={inKey.length > 0 ? 'Other songs (pad bridge skipped if not in the key)' : 'Songs'}>
                    {others.map(t => <option key={t.uri} value={t.uri}>{label(t)}</option>)}
                  </optgroup>
                )}
                {stale && <option value={pinned}>(no longer in the playlist)</option>}
              </select>
              {!pl && (
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>Import this playlist in Playlists › Spotify to pick a song.</span>
              )}
              {stale && (
                <span style={{ fontSize: 11, color: 'var(--red-bright)' }}>That song is no longer in the playlist. Pick another, or choose Auto.</span>
              )}
            </div>
          );
        })()}

        {!service.spotifyPlaylistId && (
        <div className="service-field">
          <span className="service-field-label">Last song</span>
          <select
            className="select"
            value={effectivePin ?? ''}
            disabled={!effectiveKey}
            onChange={e => {
              const val = e.target.value || undefined;
              onUpdate({ lastSongTrackId: val });
            }}
            title={!effectiveKey
              ? 'Set the first-song key first'
              : 'Pin the pre-service playlist to end on a specific track'}
          >
            {pinInheritFrom
              ? <option value="">Match first service</option>
              : <option value="">Auto</option>}
            {tracksInKey.map(t => {
              const sameTitle = tracksInKey.filter(o => o.title === t.title);
              let label = t.title;
              if (sameTitle.length > 1) {
                const sameArtist = sameTitle.filter(o => (o.artist ?? '') === (t.artist ?? ''));
                const mins = Math.floor((t.durationSec ?? 0) / 60);
                const secs = Math.round((t.durationSec ?? 0) % 60);
                const dur = `${mins}:${String(secs).padStart(2, '0')}`;
                if (sameArtist.length > 1 || !t.artist) {
                  label = `${t.title} (${dur})`;
                } else {
                  label = `${t.title} — ${t.artist}`;
                }
              }
              return <option key={t.id} value={t.id}>{label}</option>;
            })}
            {stalePinTrack && (
              <option value={stalePinTrack.id}>
                {stalePinTrack.title} (no longer in playlist)
              </option>
            )}
          </select>
          {pinInheritFrom && service.lastSongTrackId === undefined && (
            <span style={{ fontSize: 11, color: 'var(--text-faint)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {inheritHint(pinInheritFrom)} — pick to override
            </span>
          )}
          {stalePinTrack && (
            <span style={{ fontSize: 11, color: 'var(--red-bright)' }}>
              This track is no longer in the playlist. Pick another, or choose Auto.
            </span>
          )}
          {effectiveKey && tracksInKey.length === 0 && !stalePinTrack && (
            <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>
              No tracks tagged {effectiveKey} in this playlist
            </span>
          )}
        </div>
        )}

        <div className="service-field">
          <span className="service-field-label">Auto-start target</span>
          <div className="service-field-control">
            <input
              type="number"
              min={0}
              max={240}
              step={1}
              value={Math.round(service.autoStartTargetSec / 60)}
              onChange={e => {
                const mins = Math.max(0, Math.min(240, +e.target.value || 0));
                onUpdate({ autoStartTargetSec: mins * 60 });
              }}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'transparent',
                border: 'none',
                color: 'var(--text)',
                padding: 0,
                fontFamily: 'inherit',
                fontSize: 14,
              }}
              title="Minutes before service start to begin pre-service music"
            />
            <span style={{ color: 'var(--text-dim)', fontSize: 11, letterSpacing: '0.04em' }}>MIN BEFORE</span>
          </div>
        </div>

        <div className="service-field">
          <span className="service-field-label">PCO key pull</span>
          <div className="service-field-control">
            <input
              type="number"
              min={1}
              max={1440}
              step={1}
              value={service.pcoKeyLeadSec !== undefined ? Math.round(service.pcoKeyLeadSec / 60) : ''}
              placeholder="default"
              onChange={e => {
                const raw = e.target.value.trim();
                if (raw === '') { onUpdate({ pcoKeyLeadSec: undefined }); return; }
                const mins = Math.max(1, Math.min(1440, +raw || 1));
                onUpdate({ pcoKeyLeadSec: mins * 60 });
              }}
              style={{
                flex: 1,
                minWidth: 0,
                background: 'transparent',
                border: 'none',
                color: 'var(--text)',
                padding: 0,
                fontFamily: 'inherit',
                fontSize: 14,
              }}
              title="How many minutes before this service to get the first-song key from Planning Center. Leave blank to use the Settings default."
            />
            <span style={{ color: 'var(--text-dim)', fontSize: 11, letterSpacing: '0.04em' }}>MIN BEFORE</span>
          </div>
        </div>

        <div className="service-field">
          <span className="service-field-label">Pad bridge</span>
          <label
            className="service-field-control"
            style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10 }}
            title="Off: music fades out at service start, no pad."
          >
            <input
              type="checkbox"
              checked={!service.disablePadBridge}
              onChange={e => onUpdate({ disablePadBridge: !e.target.checked || undefined })}
              style={{ accentColor: 'var(--accent)', margin: 0 }}
            />
            <span style={{ color: service.disablePadBridge ? 'var(--text-faint)' : 'var(--text)', fontSize: 14 }}>
              {service.disablePadBridge ? 'Off' : 'On'}
            </span>
          </label>
        </div>

        <div className="service-field service-field-pp" style={{ gridColumn: '1 / -1' }}>
          <span className="service-field-label">ProPresenter</span>
          <button
            className={`btn-secondary ${service.proPresenterOverride ? 'btn-active' : ''}`}
            onClick={() => setPpModalOpen(true)}
            title={service.proPresenterOverride
              ? 'This service has its own ProPresenter setup'
              : 'ProPresenter setup for this service'}
            style={{ justifySelf: 'start' }}
          >
            ProPresenter setup{service.proPresenterOverride ? ' ●' : ''}
          </button>
        </div>
      </div>
      </div>
      </div>
      )}

      {ppModalOpen && (
        <ProPresenterServiceModal
          title={service.name || 'Service'}
          subtitle={`${service.date} · ${service.startTime}`}
          override={service.proPresenterOverride}
          onClose={() => setPpModalOpen(false)}
          onSave={(override) => onUpdate({ proPresenterOverride: override })}
        />
      )}
    </div>
  );
}

/** "Duplicate" on a service card: pick the day and start time for the copy. */
function DuplicateServiceDialog({ service, allServices, onClose, onConfirm }: {
  service: ServiceInstance;
  allServices: ServiceInstance[];
  onClose: () => void;
  onConfirm: (date: string, startTime: string) => void;
}) {
  const today = todayISO();
  const addDays = (iso: string, n: number) => {
    const d = new Date(iso + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const [date, setDate] = useState(() => {
    const next = addDays(service.date, 7);
    return next < today ? today : next;
  });
  const [time, setTime] = useState(service.startTime);
  const clash = allServices.find(s => s.date === date && s.startTime === time);
  const past = date < today;
  const quick: { label: string; date: string }[] = [
    { label: 'Same day', date: service.date },
    { label: 'Next day', date: addDays(service.date, 1) },
    { label: 'Next week', date: addDays(service.date, 7) },
  ];
  return (
    <div className="settings-modal-backdrop" onClick={onClose}>
      <div className="settings-modal dup-modal" onClick={e => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div>
            <div className="settings-modal-title">Duplicate {service.name || 'service'}</div>
            <div className="settings-modal-sub">Copies the playlists, key, last song, actions and ProPresenter settings.</div>
          </div>
          <button className="settings-modal-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="settings-modal-body dup-body">
          <div className="dup-quick">
            {quick.map(q => (
              <button key={q.label} type="button" className={`library-chip ${date === q.date ? 'on' : ''}`} onClick={() => {
                setDate(q.date);
                // Same day: move to the next free hour after this service.
                if (q.date === service.date) {
                  const [h, m] = service.startTime.split(':').map(Number);
                  for (let add = 1; add < 24 - h; add++) {
                    const t = `${String(h + add).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
                    if (!allServices.some(x => x.date === q.date && x.startTime === t)) { setTime(t); break; }
                  }
                }
              }}>{q.label}</button>
            ))}
          </div>
          <div className="dup-fields">
            <label>
              <span>Day</span>
              <input type="date" value={date} min={today} onChange={e => e.target.value && setDate(e.target.value)} />
            </label>
            <label>
              <span>Start time</span>
              <input type="time" value={time} onChange={e => e.target.value && setTime(e.target.value)} />
            </label>
          </div>
          <div className="dup-when">{formatDateLong(date)} at {formatTime12h(parseTime(time))}</div>
          {clash && <div className="dup-warn">There’s already a service at this day and time{clash.name ? ` (${clash.name})` : ''}. Pick another time.</div>}
          {past && <div className="dup-warn">That day has passed.</div>}
        </div>
        <div className="dup-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-primary" disabled={!!clash || past} onClick={() => onConfirm(date, time)}>Duplicate</button>
        </div>
      </div>
    </div>
  );
}

/**
 * One weekly service time in "Every week": time and name edit in place,
 * the playlists show on the row, the switch turns it on or off.
 */
function WeeklyRow({ row, onUpdate, onRemove, onEdit, onDuplicate }: {
  row: WeeklyPatternEntry;
  onUpdate: (patch: Partial<WeeklyPatternEntry>) => void;
  onRemove: () => void;
  onEdit: () => void;
  onDuplicate: (days: number[], startTime: string) => void;
}) {
  const [dupOpen, setDupOpen] = useState(false);
  const playlists = useAppStore(s => s.config.playlists);
  const defaultLeadSec = useAppStore(s => s.config.defaults.autoStartTargetSec ?? 900);
  const [editingTime, setEditingTime] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const pre = row.spotifyPlaylistId
    ? `${row.spotifyPlaylistName ?? 'Spotify playlist'} · Spotify`
    : playlists.find(pl => pl.id === row.preServicePlaylistId)?.name;
  const post = row.postServicePlaylistId?.startsWith('spotify:')
    ? `${useAppStore.getState().config.spotify?.playlistCache?.[row.postServicePlaylistId.slice(8)]?.name ?? 'Spotify playlist'} · Spotify`
    : playlists.find(pl => pl.id === row.postServicePlaylistId)?.name;
  const leadMin = Math.round((row.autoStartTargetSec ?? defaultLeadSec) / 60);
  return (
    <div className={`wk-row ${row.enabled ? '' : 'off'}`}>
      {editingTime ? (
        <input
          className="wk-time-input"
          type="time"
          autoFocus
          defaultValue={row.startTime}
          aria-label="Service start time"
          onKeyDown={e => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') { (e.target as HTMLInputElement).value = row.startTime; setEditingTime(false); }
          }}
          onBlur={e => {
            const v = e.target.value;
            if (v && v !== row.startTime) onUpdate({ startTime: v });
            setEditingTime(false);
          }}
        />
      ) : (
        <button type="button" className="wk-time" onClick={() => setEditingTime(true)} title="Click to change the start time">
          {formatTime12h(parseTime(row.startTime))}
        </button>
      )}
      <input
        className="wk-name"
        type="text"
        value={row.name ?? ''}
        placeholder="Service name"
        aria-label="Service name"
        onChange={e => onUpdate({ name: e.target.value || undefined })}
      />
      <button type="button" className="wk-music" onClick={onEdit} title="Change playlists, actions, music length, ProPresenter and pad bridge">
        <span className="wk-music-line">
          <span className="lbl">Before</span>
          <strong className={pre ? '' : 'none'}>{pre ?? 'No playlist'}</strong>
          {pre && <span className="wk-chip">{leadMin} min</span>}
        </span>
        <span className="wk-music-line">
          <span className="lbl">After</span>
          <strong className={post ? '' : 'none'}>{post ?? 'None'}</strong>
        </span>
      </button>
      <span className="wk-state">{row.enabled ? '' : 'Off'}</span>
      <Toggle
        checked={row.enabled}
        onChange={v => onUpdate({ enabled: v })}
        ariaLabel={`${row.name || 'Service'} every week`}
        title={row.enabled ? 'On: scheduled every week. Switch off to pause it.' : 'Off: kept here, but not scheduled'}
      />
      <button type="button" className="btn-secondary wk-edit" onClick={onEdit}>Edit</button>
      <button type="button" className="btn-secondary wk-edit" onClick={() => setDupOpen(true)}
        title="Copy this weekly time, with its playlists, actions and settings, to another day or time">Duplicate</button>
      <button
        type="button"
        className={`svc-a-x ${confirmRemove ? 'confirm' : ''}`}
        onClick={() => {
          if (!confirmRemove) { setConfirmRemove(true); window.setTimeout(() => setConfirmRemove(false), 3000); return; }
          onRemove();
        }}
        title="Remove this weekly time and its upcoming services"
        aria-label="Remove weekly time"
      >{confirmRemove ? 'Remove?' : '×'}</button>
      {dupOpen && (
        <DuplicateWeeklyDialog
          row={row}
          onClose={() => setDupOpen(false)}
          onConfirm={(days, time) => { onDuplicate(days, time); setDupOpen(false); }}
        />
      )}
    </div>
  );
}

/** "Duplicate" on a weekly time: pick the day(s) and start time for the copy. */
function DuplicateWeeklyDialog({ row, onClose, onConfirm }: {
  row: WeeklyPatternEntry;
  onClose: () => void;
  onConfirm: (days: number[], startTime: string) => void;
}) {
  const allRows = useAppStore(s => s.config.weeklyPattern);
  const [days, setDays] = useState<number[]>([]);
  const [time, setTime] = useState(row.startTime);
  const taken = (d: number, t: string) => allRows.some(r => r.dayOfWeek === d && r.startTime === t);
  const clashes = days.filter(d => taken(d, time));
  const toggleDay = (d: number) => {
    if (days.includes(d)) { setDays(days.filter(x => x !== d)); return; }
    setDays([...days, d].sort((x, y) => x - y));
    // Same day as the original at the same time: move to the next free hour.
    if (d === row.dayOfWeek && time === row.startTime) {
      const [h, m] = row.startTime.split(':').map(Number);
      for (let add = 1; add < 24 - h; add++) {
        const t = `${String(h + add).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
        if (!taken(d, t)) { setTime(t); break; }
      }
    }
  };
  const list = (ds: number[]) => {
    const names = ds.map(d => dayName(d));
    return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  };
  return (
    <div className="settings-modal-backdrop" onClick={onClose}>
      <div className="settings-modal dup-modal" onClick={e => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div>
            <div className="settings-modal-title">Duplicate {row.name || `${dayName(row.dayOfWeek)} ${formatTime12h(parseTime(row.startTime))}`}</div>
            <div className="settings-modal-sub">Copies the playlists, music length, actions, ProPresenter and pad bridge settings.</div>
          </div>
          <button className="settings-modal-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="settings-modal-body dup-body">
          <div className="dup-fields one">
            <div className="dup-label">Copy to</div>
            <div className="dup-quick" role="group" aria-label="Days to copy to">
              {[0, 1, 2, 3, 4, 5, 6].map(d => (
                <button key={d} type="button" aria-pressed={days.includes(d)}
                  className={`library-chip ${days.includes(d) ? 'on' : ''}`} onClick={() => toggleDay(d)}>
                  {dayName(d).slice(0, 3)}
                </button>
              ))}
            </div>
          </div>
          <div className="dup-fields">
            <label>
              <span>Start time</span>
              <input type="time" value={time} onChange={e => e.target.value && setTime(e.target.value)} />
            </label>
          </div>
          <div className="dup-when">
            {days.length === 0 ? 'Pick one or more days.' : `Every ${list(days)} at ${formatTime12h(parseTime(time))}`}
          </div>
          {clashes.length > 0 && (
            <div className="dup-warn">{list(clashes)} already {clashes.length === 1 ? 'has' : 'have'} a {formatTime12h(parseTime(time))} service. Change the time or the days.</div>
          )}
        </div>
        <div className="dup-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
          <button type="button" className="btn-primary" disabled={days.length === 0 || clashes.length > 0} onClick={() => onConfirm(days, time)}>
            Duplicate{days.length > 1 ? ` to ${days.length} days` : ''}
          </button>
        </div>
      </div>
    </div>
  );
}
