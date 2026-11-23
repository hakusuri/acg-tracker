import { useEffect, useSyncExternalStore } from 'react';
import { getBackupStatus } from './api';
import type { BackupStatus } from '../types';

let status: BackupStatus | null = null;
const listeners = new Set<() => void>();
let users = 0;
let interval: ReturnType<typeof setInterval> | undefined;
let pending = false;
export async function refreshBackupStatus() {
  if (pending) return;
  pending = true;
  try {
    const next = await getBackupStatus();
    if (JSON.stringify(next) !== JSON.stringify(status)) {
      const finished = next && !next.running && (status?.running || next.id !== status?.id);
      status = next;
      listeners.forEach(fn => fn());
      if (finished) window.dispatchEvent(new Event('backup-finished'));
    }
  } catch { /* The next poll retries when the app is available. */ }
  finally { pending = false; }
}
export function useBackup() {
  useEffect(() => {
    if (users++ === 0) { void refreshBackupStatus(); interval = setInterval(() => void refreshBackupStatus(), 1000); }
    return () => { if (--users === 0) clearInterval(interval); };
  }, []);
  return useSyncExternalStore(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => status);
}
export const backupPhase = (status: BackupStatus) => ({ queued: '等待备份', database: '生成数据库快照', resources: '复制封面与背景', finishing: '完成备份校验', completed: '备份完成', failed: '备份失败', cancelled: '备份已取消' }[status.phase] || status.phase);
