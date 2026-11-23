import { useState } from 'react';
import { cancelBackup } from '../lib/api';
import { backupPhase, useBackup } from '../lib/useBackup';
import { useSettings } from '../lib/settings';

export default function BackupNotice() {
  const status = useBackup();
  const { settings } = useSettings();
  const [dismissed, setDismissed] = useState('');
  if (!status || status.directory !== settings.dataDir || dismissed === status.id || (!status.running && status.phase !== 'failed' && !status.warning)) return null;
  return <div className="msg backup-notice" role="status" aria-live="polite">
    <span>{backupPhase(status)}{status.total > 0 && status.running ? ` · ${Math.min(100, Math.round(status.done / status.total * 100))}%` : ''}{status.error ? `：${status.error}` : ''}{status.warning ? `：${status.warning}` : ''}</span>
    {status.running ? <button className="btn ghost" onClick={() => void cancelBackup()}>取消备份</button> : <button className="btn ghost" onClick={() => setDismissed(status.id)}>关闭</button>}
  </div>;
}
