import type { CalendarDay } from '../types';

export interface CalendarSnapshot {
  days: CalendarDay[] | null;
  loading: boolean;
  refreshing: boolean;
  error: string;
  fetchedAt: string | null;
}
export interface CalendarDependencies {
  read(): Promise<string | null>;
  write(json: string): Promise<void>;
  fetch(): Promise<CalendarDay[]>;
  cover(url: string): Promise<string>;
  now(): number;
  source: string;
  directory: string;
}
const week = (time: number) => {
  const d = new Date(time);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (d.getDay() + 6) % 7);
  return d.getTime();
};
function validDays(value: unknown): value is CalendarDay[] {
  return Array.isArray(value) && value.every(d => d && Number.isInteger(d.weekday) && d.weekday >= 1 && d.weekday <= 7 && Array.isArray(d.items)
    && d.items.every((i: Record<string, unknown>) => i && Number.isFinite(i.id) && typeof i.name === 'string' && typeof i.nameCn === 'string' && (i.image == null || typeof i.image === 'string')));
}
export function createCalendarCache(deps: CalendarDependencies) {
  let value: CalendarSnapshot = { days: null, loading: true, refreshing: false, error: '', fetchedAt: null };
  let pending: Promise<void> | null = null;
  let epoch = 0;
  let disposed = false;
  let coverUsers = 0;
  let coversPending = false;
  let coversAgain = false;
  let writes = Promise.resolve();
  const listeners = new Set<() => void>();
  const notify = (patch: Partial<CalendarSnapshot>) => { value = { ...value, ...patch }; listeners.forEach(fn => fn()); };
  const save = () => {
    if (disposed) return;
    const current = epoch;
    const json = JSON.stringify({ formatVersion: 2, source: deps.source, fetchedAt: value.fetchedAt, days: value.days });
    // Serialize writes, so a slower old write cannot overwrite refreshed metadata.
    writes = writes.then(async () => { if (!disposed && current === epoch) await deps.write(json); }).catch(() => undefined);
  };
  const fillCovers = async () => {
    if (disposed || coverUsers <= 0 || !value.days) return;
    if (coversPending) { coversAgain = true; return; }
    coversPending = true;
    const current = epoch;
    const jobs = value.days.flatMap(d => d.items).filter(i => i.image && !i.coverPath);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (coverUsers > 0 && current === epoch && next < jobs.length) {
        const item = jobs[next++];
        try {
          const local = await deps.cover(item.image!);
          if (current !== epoch || !coverUsers) return;
          notify({ days: value.days!.map(d => ({ ...d, items: d.items.map(i => i.id === item.id && i.image === item.image ? { ...i, coverPath: local } : i) })) });
        } catch { /* Remote URL remains available when a cover fails. */ }
      }
    }));
    coversPending = false;
    if (current === epoch) save();
    if (coversAgain) { coversAgain = false; void fillCovers(); }
  };
  const refresh = () => {
    if (disposed) return Promise.resolve();
    if (pending) return pending;
    const current = ++epoch;
    notify({ refreshing: true, loading: !value.days, error: '' });
    pending = (async () => {
      try {
        const days = await deps.fetch();
        if (!validDays(days)) throw Error('日历数据格式无效');
        if (current !== epoch) return;
        notify({ days, fetchedAt: new Date(deps.now()).toISOString(), loading: false });
        save();
        void fillCovers();
      } catch (e) {
        if (current === epoch) notify({ error: `日历更新失败：${String(e)}${value.days ? '；保留上次缓存' : ''}` });
      } finally {
        if (current === epoch) notify({ loading: false, refreshing: false });
        pending = null;
      }
    })();
    return pending;
  };
  let initialized: Promise<void> | null = null;
  const load = () => initialized ??= (async () => {
    try {
      const raw = await deps.read();
      if (disposed) return;
      if (raw) {
        const parsed = JSON.parse(raw);
        const sourceMatches = parsed.source === deps.source || (!parsed.source && deps.source === 'https://api.bgm.tv');
        if (sourceMatches && validDays(parsed.days)) {
          const root = `${deps.directory.replace(/\\/g, '/').toLowerCase()}/calendar_cache/`;
          const days = parsed.days.map((d: CalendarDay) => ({ ...d, items: d.items.map(i => ({ ...i, coverPath: typeof i.coverPath === 'string' && i.coverPath.replace(/\\/g, '/').toLowerCase().startsWith(root) ? i.coverPath : undefined })) }));
          notify({ days, fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : null, loading: false });
          const at = Date.parse(parsed.fetchedAt);
          if (parsed.source && Number.isFinite(at) && deps.now() >= at && deps.now() - at < 3600_000 && week(at) === week(deps.now())) { void fillCovers(); return; }
        }
      }
    } catch { /* Missing, unreadable or malformed cache is rebuilt. */ }
    await refresh();
  })();
  return {
    getSnapshot: () => value,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    load,
    refresh,
    useCovers: () => { coverUsers++; void load().then(fillCovers); return () => { coverUsers = Math.max(0, coverUsers - 1); }; },
    invalidate: () => { disposed = true; epoch++; coverUsers = 0; },
  };
}
