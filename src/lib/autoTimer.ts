import { useEffect, useState } from 'react';
import { gamesRunning } from './api';
import { emitWorksChanged, setSetting, storage } from './db';

export interface AutoTimerState { timers: Record<number, string> }
let state: AutoTimerState = { timers: {} };
const listeners = new Set<() => void>();
const observerId = crypto.randomUUID();
let ticking = false;
let legacyArchived = false;
export function subscribeAutoTimer(cb: () => void): () => void {
  listeners.add(cb); cb(); return () => { listeners.delete(cb); };
}
export function useAutoTimerState(): AutoTimerState {
  const [value, setValue] = useState(state);
  useEffect(() => subscribeAutoTimer(() => setValue({ ...state })), []);
  return value;
}
/** SQLite owns durable heartbeats and idempotent settlement, including after restart. */
export async function autoTimerTick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    if (!legacyArchived) {
      const legacy = localStorage.getItem('acg_auto_timers');
      if (legacy) {
        // Old timers have no last-confirmed heartbeat: archive instead of inventing offline time.
        await setSetting('legacy_auto_timers_archive', legacy);
        localStorage.removeItem('acg_auto_timers');
      }
      legacyArchived = true;
    }
    const candidates = await storage<{ libraryId: string; generation: number; games: Array<{ id: number; game_path: string }> }>('timer_candidates');
    const running = candidates.games.length ? await gamesRunning(candidates.games.map((g) => g.game_path)) : [];
    const rows = await storage<Array<{ work_id: number; elapsed_ms: number }>>('timer_tick', {
      libraryId: candidates.libraryId, generation: candidates.generation, observerId,
      runningIds: candidates.games.filter((_, i) => running[i]).map((g) => g.id),
    });
    const timers: Record<number, string> = {};
    for (const row of rows) timers[row.work_id] = new Date(Date.now() - row.elapsed_ms).toISOString();
    const settled = Object.keys(state.timers).some((id) => !(Number(id) in timers));
    state = { timers }; for (const listener of listeners) listener();
    if (settled) emitWorksChanged();
  } catch (e) { console.error('自动计时未提交，将在下轮重试', e); }
  finally { ticking = false; }
}
