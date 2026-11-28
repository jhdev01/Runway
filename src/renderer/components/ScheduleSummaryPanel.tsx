import React from 'react';
import { useAppStore } from '../state/store';
import { todayISO, formatTime12h, parseTime } from '../lib/format';
import { keyColor, displayKey } from '@shared/music';
import type { KeyName } from '@shared/types';

export function ScheduleSummaryPanel() {
  const services = useAppStore(s => s.config.services);
  const keyMode = useAppStore(s => s.config.defaults.keyDisplayMode ?? 'sharp');
  const today = todayISO();
  const todayServices = services
    .filter(s => s.date === today)
    .sort((a, b) => a.startTime.localeCompare(b.startTime));

  return (
    <div className="panel-section">
      <div className="panel-header">
        <div className="panel-title">Today</div>
      </div>
      {todayServices.length === 0 ? (
        <div className="schedule-item-empty">No services today</div>
      ) : (
        todayServices.map(svc => {
          const cls = svc.status === 'live' ? 'now'
                    : svc.status === 'queued' ? 'next' : '';
          return (
            <div key={svc.id} className={`schedule-item ${cls} st-${svc.status}`}>
              <span className="schedule-when">
                <span className="schedule-name">{svc.name || 'Service'}</span>
                <span className="schedule-time">{formatTime12h(parseTime(svc.startTime))}</span>
              </span>
              {svc.firstSongKey
                ? <span className="schedule-key" style={{ background: keyColor(svc.firstSongKey as KeyName).bg, color: keyColor(svc.firstSongKey as KeyName).fg }}>{displayKey(svc.firstSongKey as KeyName, keyMode)}</span>
                : <span className="schedule-key none">—</span>}
              <span className="schedule-meta">{svc.status === 'queued' ? 'Armed' : svc.status === 'live' ? 'Live' : svc.status === 'completed' ? 'Done' : 'Scheduled'}</span>
            </div>
          );
        })
      )}
    </div>
  );
}
