import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { downloadCalendarCover, fetchBangumiCalendar, readCalendarCache, writeCalendarCache } from './api';
import { createCalendarCache } from './calendarCache';
import { useSettings } from './settings';

let shared: { key: string; service: ReturnType<typeof createCalendarCache> } | null = null;
const invalidate = () => { shared?.service.invalidate(); shared = null; };
window.addEventListener('library-changed', invalidate);
window.addEventListener('calendar-cache-cleared', invalidate);

export function useCalendar(downloadCovers = false) {
  const { settings } = useSettings();
  const key = JSON.stringify([settings.dataDir, settings.bangumiApiBase, settings.proxyMode, settings.proxyUrl]);
  const service = useMemo(() => {
    if (shared?.key === key) return shared.service;
    shared?.service.invalidate();
    const source = settings.bangumiApiBase.replace(/\/+$/, '');
    const cfg = { apiBase: source, proxyMode: settings.proxyMode, proxyUrl: settings.proxyUrl };
    const service = createCalendarCache({ source, directory: settings.dataDir, now: Date.now,
      read: () => readCalendarCache(settings.dataDir), write: json => writeCalendarCache(settings.dataDir, json),
      fetch: () => fetchBangumiCalendar(cfg), cover: url => downloadCalendarCover(url, { ...cfg, dataDir: settings.dataDir }),
    });
    shared = { key, service };
    return service;
  }, [key]); // The key includes every request and directory setting.
  useEffect(() => { void service.load(); }, [service]);
  useEffect(() => downloadCovers && settings.downloadCovers ? service.useCovers() : undefined, [service, downloadCovers, settings.downloadCovers]);
  return { ...useSyncExternalStore(service.subscribe, service.getSnapshot), refresh: service.refresh };
}
