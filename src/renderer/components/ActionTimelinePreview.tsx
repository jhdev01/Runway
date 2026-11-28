import React from 'react';
import type { Action, ActionAnchor } from '@shared/types';
import { ACTION_META, describeAction } from '../lib/actionMeta';

/**
 * Picture of where a sequence's actions fire: before the music, during
 * the pre-service music, at service start, after. Display only; the
 * spacing is schematic (a 30-minute runway), not the real schedule.
 */
const PRE = 8, MUSIC = 64, AFTER = 28;      // zone widths in %
const MUSIC_SEC = 1800, AFTER_SEC = 600, PRE_SEC = 300, SONG = 6;

function positionOf(a: Action, seqAnchor: ActionAnchor): number {
  if (a.songAnchor === 'first_song') return PRE + Math.min(MUSIC - 2, Math.max(0, (a.songOffset ?? 0)) * SONG + 1);
  if (a.songAnchor === 'last_song') return PRE + MUSIC - SONG + Math.max(-MUSIC + 2, Math.min(0, (a.songOffset ?? 0)) * SONG);
  const anchor = a.anchor ?? seqAnchor;
  const off = a.offsetSec;
  if (anchor === 'playlist_start') {
    if (off < 0) return Math.max(1, PRE * (1 + off / PRE_SEC));
    return PRE + MUSIC * Math.min(1, off / MUSIC_SEC);
  }
  if (off <= 0) return Math.max(PRE, PRE + MUSIC * (1 + off / MUSIC_SEC));
  return PRE + MUSIC + AFTER * Math.min(0.97, off / AFTER_SEC);
}

export function ActionTimelinePreview({ actions, sequenceAnchor }: { actions: Action[]; sequenceAnchor: ActionAnchor }) {
  const items = actions
    .map(a => ({ a, pos: positionOf(a, sequenceAnchor), meta: ACTION_META[a.payload.type] }))
    .sort((x, y) => x.pos - y.pos);
  // Stagger labels on two rows when markers sit close together.
  let lastPos = -100, row = 0;
  const placed = items.map(it => {
    row = it.pos - lastPos < 14 ? (row + 1) % 2 : 0;
    lastPos = it.pos;
    return { ...it, row };
  });
  return (
    <div className="atl" aria-label="Where these actions fire">
      <div className="atl-zones">
        <div className="atl-zone pre" style={{ width: `${PRE}%` }} />
        <div className="atl-zone music" style={{ width: `${MUSIC}%` }}><span>Pre-service music</span></div>
        <div className="atl-zone after" style={{ width: `${AFTER}%` }}><span>Service</span></div>
        <div className="atl-mark start" style={{ left: `${PRE}%` }}><span>Music starts</span></div>
        <div className="atl-mark service" style={{ left: `${PRE + MUSIC}%` }}><span>0:00 · service start</span></div>
        {placed.map(({ a, pos, meta, row }) => (
          <div
            key={a.id}
            className={`atl-pin ${a.enabled ? '' : 'off'} row-${row}`}
            style={{ left: `${pos}%`, ['--tone' as string]: meta?.color ?? '#3ba0e6' } as React.CSSProperties}
            title={describeAction(a)}
          >
            <i>{meta?.icon ?? '•'}</i>
            <span>{describeAction(a)}</span>
          </div>
        ))}
      </div>
      {items.length === 0 && <div className="atl-empty">Add an action to see where it fires.</div>}
    </div>
  );
}
