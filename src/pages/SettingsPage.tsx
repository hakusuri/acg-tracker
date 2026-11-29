import { useCallback, useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, writeTextFile } from '@tauri-apps/plugin-fs';
import GlassModal from '../components/GlassModal';
import { startBackup, previewBackup, deleteBackup, checkUpdate, deleteAllCovers, deleteBackground, deleteCalendarCache, deleteCoverFile, downloadCover, getDataDir, exportLibrary, openLibrary, listBackups, migrateDataDir, openDataDir, pathExists, restoreBackup, saveBackground, toAssetUrl } from '../lib/api';
import { openExternal } from '../lib/api';
import { CATEGORIES, CATEGORY_LABELS, STATUSES, STATUS_LABELS } from '../lib/constants';
import { clearWorks, exportRecords, getLibraryInfo, getSetting, importRecords, listWorks, updateCover } from '../lib/db';
import type { LibraryInfo } from '../lib/db';
import { useSettings } from '../lib/settings';
import type { AppSettings, CloseBehavior, Density, ProxyMode, SortKey, ThemeMode, ViewMode } from '../lib/settings';
import type { BackupInfo, BackupMode, BackupPreview, UpdateCheck } from '../types';
import { backupPhase, refreshBackupStatus, useBackup } from '../lib/useBackup';
import pkg from '../../package.json';
import { exportFullJson, previewFullJson, importFullJson } from '../lib/jsonLibrary';
import type { JsonPreview } from '../lib/jsonLibrary';

const SORT_LABELS: Record<SortKey, string> = {
  created_desc: '最新添加',
  created_asc: '最早添加',
  year_desc: '年份新→旧',
  year_asc: '年份旧→新',
  rating_desc: '评分高→低',
  title: '标题排序',
};

const THEME_LABELS: Record<ThemeMode, string> = { auto: '跟随系统', light: '浅色', dark: '深色' };
const DENSITY_LABELS: Record<Density, string> = { comfortable: '舒适', compact: '紧凑' };
const VIEW_LABELS: Record<ViewMode, string> = { grid: '网格', list: '列表' };
const CLOSE_BEHAVIOR_LABELS: Record<CloseBehavior, string> = { exit: '直接退出', tray: '最小化到托盘' };
const PROXY_LABELS: Record<ProxyMode, string> = { auto: '跟随系统', direct: '直连', custom: '自定义' };

const SETTINGS_SECTIONS = [
  { id: 'appearance', label: '外观与体验', hint: '主题 · 视图 · 窗口', description: '选择习惯的显示方式，打造自己的记录空间。' },
  { id: 'preferences', label: '记录偏好', hint: '分类 · 状态 · 排序', description: '为新增作品和浏览列表设置顺手的默认值。' },
  { id: 'backup', label: '备份与恢复', hint: '备份策略 · 历史快照', description: '选择保存范围，随时为自己的记录留一份副本。' },
  { id: 'library', label: '资料库与迁移', hint: '存储位置 · 导入导出', description: '管理资料库位置，在设备之间迁移和交换记录。' },
  { id: 'network', label: '网络与图片', hint: '搜索 · 代理 · 缓存', description: '调整数据来源、网络连接和本地图片资源。' },
  { id: 'about', label: '关于应用', hint: '版本 · 更新', description: 'ACG Tracker，陪你记录每一段喜欢的故事。' },
] as const;
type SettingsSection = typeof SETTINGS_SECTIONS[number]['id'];

function SettingsIcon({ name }: { name: SettingsSection }) {
  const paths: Record<SettingsSection, string> = {
    appearance: 'M12 3a9 9 0 1 0 0 18h1a2 2 0 0 0 1-3.7 1.4 1.4 0 0 1 .7-2.6H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3ZM7 10h.01M10 6h.01M15 6h.01M18 10h.01',
    preferences: 'M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4',
    backup: 'M12 16V4m-4 4 4-4 4 4M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6',
    library: 'M3 7V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
    network: 'M3 9a14 14 0 0 1 18 0M6 13a9 9 0 0 1 12 0M9 17a4 4 0 0 1 6 0M12 21h.01',
    about: 'M12 11v6m0-10h.01M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  };
  return <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function backupModeLabel(mode: BackupMode | null) {
  return mode === 'database' ? '仅数据库' : mode === 'full' ? '数据库和封面' : '旧版 · 范围未知';
}

function SettingRow({ label, desc, children }: { label: string; desc?: string; children?: ReactNode }) {
  const id = useId();
  return (
    <div className="setting-row" role="group" aria-labelledby={id}>
      <div className="setting-info">
        <div className="setting-label" id={id}>{label}</div>
        {desc && <div className="setting-desc">{desc}</div>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      type="button"
      className={`toggle ${checked ? 'on' : ''}`}
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
      aria-label={label}
      disabled={disabled}
    >
      <span className="toggle-knob" />
    </button>
  );
}

function formatBackupTime(secs: string): string {
  const n = Number(secs);
  if (!n) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false });
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(iso: string | null): string {
  if (!iso) return '尚未备份';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export default function SettingsPage() {
  const navigate=useNavigate();
  const [params]=useSearchParams();
  const { settings, update, reload } = useSettings();
  const [section, setSection] = useState<SettingsSection>(() => SETTINGS_SECTIONS.some(s=>s.id===params.get('section'))?params.get('section') as SettingsSection:'appearance');
  const [dataDir, setDataDir] = useState('');
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [jsonImport, setJsonImport] = useState<{ payload: unknown; preview: JsonPreview; library: LibraryInfo } | null>(null);
  const [importedJsonPath, setImportedJsonPath] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearLibrary, setClearLibrary] = useState<LibraryInfo | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheck | null>(null);
  const [updating, setUpdating] = useState(false);
  const [confirmClearCache, setConfirmClearCache] = useState(false);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [selectedBackup, setSelectedBackup] = useState('');
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [preview, setPreview] = useState<BackupPreview | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupInfo | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BackupInfo | null>(null);
  const backupStatus = useBackup();
  const backupRunning = !!backupStatus?.running;
  const selectedInfo = backups.find(b => b.path === selectedBackup);

  const refresh = useCallback(async () => {
    try {
      const [dir, lb] = await Promise.all([getDataDir(), getSetting('last_backup_at')]);
      setDataDir(dir);
      setLastBackup(lb);
      const bs = await listBackups(settings.dataDir);
      setBackups(bs);
      setSelectedBackup((cur) => bs.some((b) => b.path === cur) ? cur : bs[0]?.path || '');
    } catch (e) {
      console.error('加载设置页信息失败', e);
    }
  }, [settings.dataDir]);

  useEffect(() => {
    void refresh();
    const done = () => void refresh();
    window.addEventListener('backup-finished', done);
    return () => window.removeEventListener('backup-finished', done);
  }, [refresh]);

  const patch = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    void update({ [key]: value }).catch(e => setMessage(`设置保存失败：${String(e)}`));
  };

  const exportData = async (full = true) => {
    setBusy(true);
    setMessage('');
    try {
      const payload = full ? await exportFullJson(await getLibraryInfo()) : await exportRecords();
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const path = await save({
        defaultPath: `acg-tracker-${full ? 'library' : 'works'}-${stamp}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (typeof path === 'string') {
        await writeTextFile(path, JSON.stringify(payload, null, 2));
        setMessage(`已导出${full ? '完整数据库 JSON（不含图片文件）' : '兼容版作品 JSON'}到 ${path}`);
      }
    } catch (e) {
      setMessage(`导出失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = async () => {
    setBusy(true);
    setMessage('');
    try {
      const works = await listWorks();
      const headers = [
        'id', 'title', 'category', 'year', 'season', 'status', 'total_count', 'current_count',
        'count_unit', 'rating', 'my_rating', 'synopsis', 'tags', 'notes', 'cover_path', 'cover_url', 'links',
        'source', 'start_date', 'end_date', 'playtime_minutes', 'game_path', 'bangumi_id',
        'vndb_id', 'mal_id', 'anilist_id', 'created_at', 'updated_at',
      ];
      const esc = (v: unknown): string => {
        const s = v == null ? '' : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [
        headers.join(','),
        ...works.map((w) => headers.map((h) => esc((w as unknown as Record<string, unknown>)[h])).join(',')),
      ];
      const csv = '\ufeff' + lines.join('\r\n');
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      const path = await save({
        defaultPath: `acg-tracker-export-${stamp}.csv`,
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (typeof path === 'string') {
        await writeTextFile(path, csv);
        setMessage(`已导出 ${works.length} 条作品到 ${path}`);
      }
    } catch (e) {
      setMessage(`导出失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const importData = async () => {
    setBusy(true);
    setMessage('');
    try {
      const library = await getLibraryInfo();
      const path = await open({ multiple: false, filters: [{ name: 'JSON', extensions: ['json'] }] });
      if (typeof path !== 'string') return;
      const text = await readTextFile(path);
      const payload: unknown = JSON.parse(text);
      if (payload && typeof payload === 'object' && ('kind' in payload || ('version' in payload && payload.version === 3))) {
        const preview = await previewFullJson(payload, library);
        setJsonImport({ payload, preview, library });
        return;
      }
      const counts = await importRecords(payload, library);
      setMessage(`导入完成：新增 ${counts.inserted} 条，合并 ${counts.merged} 条，跳过重复 ${counts.skipped} 条`);
      await refresh();
    } catch (e) {
      setMessage(`导入失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const confirmJsonImport = async () => {
    if (!jsonImport || busy) return;
    setBusy(true); setMessage('');
    try {
      const parent = await open({ directory: true, multiple: false, title: '选择新资料库的存放位置（将创建独立子目录）' });
      if (typeof parent !== 'string') return;
      const result = await importFullJson(jsonImport.payload, jsonImport.preview, parent, jsonImport.library);
      setImportedJsonPath(result.directory);
      setMessage(`完整 JSON 已恢复到 ${result.directory}。当前资料库保留；图片文件需从完整备份复制。`);
      setJsonImport(null);
    } catch (e) { setMessage(`完整 JSON 导入失败：${String(e)}`); }
    finally { setBusy(false); }
  };

  const doClear = async () => {
    setConfirmClear(false);
    setBusy(true);
    try {
      if (!clearLibrary) throw new Error('请重新确认要清空的资料库');
      await clearWorks(clearLibrary);
      let coverCount = 0;
      try {
        coverCount = await deleteAllCovers(settings.dataDir);
      } catch {
        // 封面删除失败不阻塞
      }
      try {
        await deleteCalendarCache(settings.dataDir);
      } catch {
        // 日历缓存删除失败不阻塞
      }
      setMessage(`已清空全部作品数据（含 ${coverCount} 个本地封面缓存与日历缓存）`);
      await refresh();
    } catch (e) {
      setMessage(`清空失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const pickBackground = async () => {
    const file = await open({
      multiple: false,
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp'] }],
    });
    if (typeof file !== 'string') return;
    setBusy(true);
    setMessage('');
    try {
      const saved = await saveBackground(file, settings.dataDir);
      await update({ backgroundImage: saved });
      setMessage('背景图片已更新');
    } catch (e) {
      setMessage(`背景图片设置失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const clearBackground = async () => {
    setBusy(true);
    setMessage('');
    try {
      await update({ backgroundImage: '' });
      if (settings.backgroundImage) {
        await deleteBackground(settings.backgroundImage, settings.dataDir);
      }
      setMessage('已清除背景图片');
    } catch (e) {
      setMessage(`背景清理未完全完成，未删除的文件已保留：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const pickDataDir = async () => {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir !== 'string' || !dir.trim()) return;
    setBusy(true);
    setMessage('');
    try {
      await migrateDataDir(dir);
      await reload();
      await refresh();
      setMessage(`数据目录已切换到：${dir}`);
    } catch (e) {
      setMessage(`切换数据目录失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const resetDataDir = async () => {
    setBusy(true);
    setMessage('');
    try {
      await openLibrary(await getDataDir());
      await reload();
      await refresh();
      setMessage('已恢复默认数据目录（原自定义目录中的文件仍保留）');
    } catch (e) {
      setMessage(`恢复默认目录失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const pickExistingLibrary = async () => {
    const directory = await open({ directory: true, multiple: false });
    if (typeof directory !== 'string') return;
    setBusy(true);
    try { await openLibrary(directory); await reload(); await refresh(); setMessage('已打开已有资料库，原资料库保留'); }
    catch (e) { setMessage(`打开失败：${String(e)}`); }
    finally { setBusy(false); }
  };

  const exportFullLibrary = async () => {
    const directory = await open({ directory: true, multiple: false });
    if (typeof directory !== 'string') return;
    setBusy(true);
    try { const result = await exportLibrary(directory); setMessage(`完整资料库已导出：${result}。复制整个目录后可在另一台电脑上打开。`); }
    catch (e) { setMessage(`导出失败：${String(e)}`); }
    finally { setBusy(false); }
  };

  const cacheCovers = async () => {
    setBusy(true);
    setMessage('');
    try {
      const works = await listWorks();
      let cached = 0;
      for (const w of works) {
        const isRemote = /^https?:\/\//i.test(w.cover_path ?? '');
        const localPath = !isRemote ? (w.cover_path ?? '') : '';
        const localOk = localPath ? await pathExists(localPath) : false;
        // 在线地址优先；兼容历史数据里 cover_path 直接存远程 URL 的情况
        const remote = w.cover_url || (isRemote ? (w.cover_path ?? '') : '');
        if (!remote || localOk) continue;
        try {
          const local = await downloadCover(remote, { proxyMode: settings.proxyMode, proxyUrl: settings.proxyUrl, dataDir: settings.dataDir });
          await updateCover(w.id, local, w);
          cached++;
        } catch {
          // 单条失败跳过
        }
      }
      setMessage(`封面缓存完成：缓存 ${cached} 条（缺少本地缓存的已按在线地址下载）`);
    } catch (e) {
      setMessage(`缓存封面失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const clearCoverCache = async () => {
    setConfirmClearCache(false);
    setBusy(true);
    setMessage('');
    try {
      const works = await listWorks();
      let cleared = 0;
      for (const w of works) {
        const isRemote = /^https?:\/\//i.test(w.cover_path);
        if (!w.cover_path || isRemote) continue;
        await updateCover(w.id, '', w);
        try {
          await deleteCoverFile(w.cover_path, settings.dataDir);
        } catch {
          // 单个删除失败继续
        }
        cleared++;
      }
      try {
        await deleteCalendarCache(settings.dataDir);
      } catch {
        // 日历缓存删除失败不阻塞
      }
      setMessage(`已清除 ${cleared} 条作品的本地封面缓存与日历缓存（在线地址已保留）`);
      await refresh();
    } catch (e) {
      setMessage(`清除封面缓存失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const doCheckUpdate = async () => {
    setUpdating(true);
    setMessage('');
    try {
      const info = await checkUpdate(pkg.version, '');
      setUpdateInfo(info);
    } catch (e) {
      setUpdateInfo(null);
      setMessage(`检查更新失败：${String(e)}`);
    } finally {
      setUpdating(false);
    }
  };

  const doRestore = async () => {
    setConfirmRestore(false);
    setBusy(true);
    setMessage('');
    try {
      if (!preview || !restoreTarget) throw Error('请先检查备份');
      await restoreBackup(restoreTarget.path, settings.dataDir, preview);
      await reload();
      await refresh();
      setMessage('数据库已从备份恢复');
    } catch (e) {
      setMessage(`恢复失败：${String(e)}`);
      try {
        await reload();
      } catch {
        // 恢复失败后尽力重连
      }
    } finally {
      setBusy(false);
    }
  };

  const doBackup = async () => {
    try {
      await startBackup(Math.max(1, settings.backupCount || 1), settings.backupMode);
      await refreshBackupStatus();
      setMessage('');
    } catch (e) { setMessage(`备份失败：${String(e)}`); }
  };
  const prepareRestore = async () => {
    if (!selectedInfo) return;
    const target = selectedInfo;
    setBusy(true);
    setPreview(null);
    try {
      setPreview(await previewBackup(target.path));
      setRestoreTarget(target);
      setConfirmRestore(true);
    } catch (e) { setMessage(`备份检查失败：${String(e)}`); }
    finally { setBusy(false); }
  };
  const doDeleteBackup = async () => {
    setConfirmDelete(false);
    setBusy(true);
    try { if (!deleteTarget) throw Error('请选择备份'); await deleteBackup(deleteTarget.path); await refresh(); setMessage('已删除所选普通备份及其资源。'); }
    catch (e) { setMessage(`删除失败：${String(e)}`); }
    finally { setBusy(false); }
  };

  return (
    <div className="page settings-page">
      <div className="page-head">
        <div>
          <h1>设置</h1>
          <p className="page-sub">让记录更合心意，也让每一份数据安心保存。</p>
        </div>
      </div>

      {message && <div className="msg" role="status">{message}</div>}

      <div className="settings-layout">
        <nav className="glass settings-nav" aria-label="设置分类">
          <div className="settings-nav-label">偏好与管理</div>
          {SETTINGS_SECTIONS.map(item => (
            <button key={item.id} type="button" className={`settings-nav-item ${section === item.id ? 'active' : ''}`}
              aria-current={section === item.id ? 'page' : undefined} onClick={() => { setSection(item.id); setMessage(''); }}>
              <SettingsIcon name={item.id} /><span><strong>{item.label}</strong><small>{item.hint}</small></span>
              <span className="settings-nav-arrow" aria-hidden="true">›</span>
            </button>
          ))}
          <div className="settings-nav-footer">ACG Tracker <span>v{pkg.version}</span></div>
        </nav>
        <div className="settings-content" key={section}>
          <div className="settings-content-head"><h2>{SETTINGS_SECTIONS.find(item => item.id === section)?.label}</h2>
            <p>{SETTINGS_SECTIONS.find(item => item.id === section)?.description}</p></div>
          {section === 'appearance' && <section className="glass settings-section">
          <h2>外观</h2>
          <SettingRow label="主题" desc="深色/浅色或跟随系统">
            <select aria-label="主题" className="select select-sm" value={settings.theme} onChange={(e) => patch('theme', e.target.value as ThemeMode)}>
              {(Object.keys(THEME_LABELS) as ThemeMode[]).map((k) => (
                <option key={k} value={k}>{THEME_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="卡片密度" desc="首页作品卡片的显示密度">
            <select aria-label="卡片密度" className="select select-sm" value={settings.density} onChange={(e) => patch('density', e.target.value as Density)}>
              {(Object.keys(DENSITY_LABELS) as Density[]).map((k) => (
                <option key={k} value={k}>{DENSITY_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="默认视图" desc="首页作品的展示方式">
            <select aria-label="默认视图" className="select select-sm" value={settings.viewMode} onChange={(e) => patch('viewMode', e.target.value as ViewMode)}>
              {(Object.keys(VIEW_LABELS) as ViewMode[]).map((k) => (
                <option key={k} value={k}>{VIEW_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="关闭按钮行为" desc="点击窗口关闭按钮时直接退出，或最小化到系统托盘（托盘图标可恢复/退出）">
            <select aria-label="关闭按钮行为" className="select select-sm" value={settings.closeBehavior} onChange={(e) => patch('closeBehavior', e.target.value as CloseBehavior)}>
              {(Object.keys(CLOSE_BEHAVIOR_LABELS) as CloseBehavior[]).map((k) => (
                <option key={k} value={k}>{CLOSE_BEHAVIOR_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="背景图片" desc="自定义应用背景（建议深色系图片，保证文字可读）">
            <div className="setting-btns">
              <button className="btn ghost" type="button" onClick={() => void pickBackground()} disabled={busy}>
                选择图片
              </button>
              {settings.backgroundImage && (
                <button className="btn ghost" type="button" onClick={() => void clearBackground()} disabled={busy}>
                  清除
                </button>
              )}
            </div>
          </SettingRow>
          {settings.backgroundImage && (
            <div className="bg-preview-row">
              <img
                className="bg-preview"
                src={/^https?:\/\//i.test(settings.backgroundImage) ? settings.backgroundImage : toAssetUrl(settings.backgroundImage)}
                alt="背景预览"
                onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }}
              />
            </div>
          )}
        </section>}
          {section === 'preferences' && <section className="glass settings-section">
          <h2>默认行为</h2>
          <SettingRow label="默认类别" desc="添加作品时预选的类别">
            <select aria-label="默认类别" className="select select-sm" value={settings.defaultCategory} onChange={(e) => patch('defaultCategory', e.target.value as AppSettings['defaultCategory'])}>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="默认状态" desc="新作品默认的观看/阅读状态">
            <select aria-label="默认状态" className="select select-sm" value={settings.defaultStatus} onChange={(e) => patch('defaultStatus', e.target.value as AppSettings['defaultStatus'])}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>{STATUS_LABELS[s]}</option>
              ))}
            </select>
          </SettingRow>
          <SettingRow label="首页默认排序" desc="打开首页时的初始排序方式">
            <select aria-label="首页默认排序" className="select select-sm" value={settings.defaultSort} onChange={(e) => patch('defaultSort', e.target.value as SortKey)}>
              {(Object.keys(SORT_LABELS) as SortKey[]).map((k) => (
                <option key={k} value={k}>{SORT_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
        </section>}
          {section === 'backup' && <>
            <section className="glass settings-section backup-strategy">
              <div className="settings-card-head"><div><h2>备份策略</h2><p>手动和自动备份共用以下范围，每份备份均记录实际内容。</p></div><span className="settings-tag">本地备份</span></div>
              <fieldset className="backup-mode-picker"><legend>备份范围</legend>
                {(['database', 'full'] as BackupMode[]).map(mode => (
                  <label key={mode} className={`backup-mode-option ${settings.backupMode === mode ? 'selected' : ''}`}>
                    <input type="radio" name="backupMode" value={mode} checked={settings.backupMode === mode} onChange={() => patch('backupMode', mode)} />
                    <span><strong>{mode === 'database' ? '仅数据库' : '数据库和封面'}</strong><small>{mode === 'database' ? '作品、进度、评分、动态、会话与设置；体积更小。' : '完整记录，以及本地作品封面和自定义背景图片。'}</small></span>
                  </label>
                ))}
              </fieldset>
              <div className="settings-inline-note">{settings.backupMode === 'database' ? '仅保存图片路径和在线地址，不复制图片文件。迁移到另一台电脑时，建议选择“数据库和封面”。' : '包含本地作品封面和自定义背景图片，可离线恢复；不保存可重新下载的日历缓存。'}</div>
              <details className="settings-disclosure backup-policy"><summary>自动备份与保留策略<span>{settings.autoBackup ? '已开启' : '未开启'} · 保留 {settings.backupCount} 份</span></summary>
              <SettingRow label="启动时自动备份" desc="首页显示后在后台执行，可以继续使用应用">
                <Toggle label="启动时自动备份" checked={settings.autoBackup} onChange={v => patch('autoBackup', v)} />
              </SettingRow>
              <SettingRow label="保留普通备份" desc="两种范围合计保留 1–20 份；安全快照单独保留">
                <div className="setting-count"><input aria-label="保留普通备份" className="input input-sm" type="number" min={1} max={20} value={settings.backupCount}
                  onChange={e => { const n = parseInt(e.target.value, 10); if (!Number.isNaN(n)) patch('backupCount', Math.min(20, Math.max(1, n))); }} /><span>份</span></div>
              </SettingRow>
              </details>
              <div className="settings-action-bar"><div><span>上次完成备份</span><strong>{formatTime(lastBackup)}</strong></div>
                <button className="btn" type="button" onClick={() => void doBackup()} disabled={busy || backupRunning}>{backupRunning && backupStatus ? backupPhase(backupStatus) : '立即备份'}</button>
              </div>
              {backupRunning && backupStatus && <div className="settings-backup-progress" role="status"><span>{backupStatus.mode === 'database' ? '仅数据库' : '数据库和封面'} · {backupPhase(backupStatus)}</span><progress aria-label="备份进度" value={backupStatus.total ? backupStatus.done : undefined} max={backupStatus.total || 1} /></div>}
            </section>
            <section className="glass settings-section">
              <div className="settings-card-head"><div><h2>备份历史与恢复</h2><p>恢复前会校验文件，并展示数据条数的变化。</p></div><span className="settings-tag">{backups.length} 份</span></div>
              {backups.length === 0 ? <div className="settings-empty">还没有本地备份，先创建一份安心保存记录。</div> : <>
                <select aria-label="选择备份" className="select backup-history-select" value={selectedBackup} disabled={busy || backupRunning} onChange={e => setSelectedBackup(e.target.value)}>
                  {backups.map(b => <option key={b.path} value={b.path}>{b.kind === 'safety' ? '安全快照 · ' : ''}{formatBackupTime(b.modified)} · {backupModeLabel(b.mode)} · {formatBytes(b.totalSize)}</option>)}
                </select>
                {selectedInfo && <div className="backup-selection-info"><div className="backup-meta-tags"><span className="settings-tag">{backupModeLabel(selectedInfo.mode)}</span><span>{selectedInfo.counts ? `${selectedInfo.counts.works} 部作品 · ` : ''}{formatBytes(selectedInfo.totalSize)}</span><span>{selectedInfo.checksummed ? '支持文件校验' : '旧格式备份'}</span></div><p title={selectedInfo.name}>{selectedInfo.name}</p></div>}
                <div className="settings-history-actions"><span>{selectedInfo?.kind === 'safety' ? '安全快照受保护，不参与自动清理。' : '两种备份和旧版备份均可恢复。'}</span><div className="setting-btns">
                  <button className="btn ghost" type="button" onClick={() => { setDeleteTarget(selectedInfo || null); setConfirmDelete(true); }} disabled={busy || backupRunning || !selectedInfo || selectedInfo.kind === 'safety'}>删除备份</button>
                  <button className="btn" type="button" onClick={() => void prepareRestore()} disabled={busy || backupRunning || !selectedBackup}>恢复</button>
                </div></div>
              </>}
              <details className="settings-disclosure"><summary>备份保存在哪里？安全快照是什么？</summary><p>备份位于当前资料库的 backups 文件夹。复制备份时请同时携带同名 .db 文件与 .assets 文件夹，其中包含校验清单。</p><p>升级、恢复、迁移和清空作品前创建的安全快照，始终包含数据库、封面和背景，不受普通备份范围与份数影响。</p><button className="btn ghost" type="button" onClick={() => void openDataDir(settings.dataDir)}>打开数据目录</button></details>
            </section>
          </>}
          {section === 'library' && <>
            <section className="glass settings-section">
              <div className="settings-card-head"><div><h2>资料库位置</h2><p>数据库、图片和备份集中保存在同一目录。</p></div><span className="settings-tag">当前资料库</span></div>
              <div className="settings-directory"><code>{settings.dataDir || dataDir || '加载中…'}</code><button className="btn ghost" type="button" onClick={() => void openDataDir(settings.dataDir)} disabled={!dataDir}>打开目录</button></div>
              <SettingRow label="迁移到新目录" desc="整体复制资料库，原目录保留；不会覆盖已有目标库"><button className="btn ghost" type="button" onClick={() => void pickDataDir()} disabled={busy || backupRunning}>选择新目录</button></SettingRow>
              <SettingRow label="打开已有资料库" desc="切换到其他便携版或安装版的数据目录"><button className="btn ghost" type="button" onClick={() => void pickExistingLibrary()} disabled={busy || backupRunning}>选择资料库</button></SettingRow>
              {settings.dataDir && settings.dataDir !== dataDir && <SettingRow label="恢复默认位置" desc="打开程序默认资料库，自定义目录中的文件保留"><button className="btn ghost" type="button" onClick={() => void resetDataDir()} disabled={busy || backupRunning}>恢复默认</button></SettingRow>}
            </section>
            <section className="glass settings-section">
              <div className="settings-card-head"><div><h2>资料库体检</h2><p>核对历史数据、来源 ID 与封面；修复前预览并保留安全快照。</p></div><button className="btn ghost" type="button" onClick={()=>navigate('/health')}>健康检查</button></div>
            </section>
            <section className="glass settings-section">
              <div className="settings-card-head"><div><h2>导入与导出</h2><p>搬家使用完整资料库；交换作品记录使用 JSON。</p></div></div>
              <SettingRow label="完整资料库" desc="包含数据库、本地封面和背景，可在另一台电脑直接打开"><button className="btn ghost" type="button" onClick={() => void exportFullLibrary()} disabled={busy || backupRunning}>导出完整资料库</button></SettingRow>
              <SettingRow label="完整数据库 JSON" desc="保留进度明细、系列、关联、历史和回收站；不含图片文件。导入前预览，并恢复到独立资料库"><div className="setting-btns"><button className="btn ghost" type="button" onClick={() => void exportData()} disabled={busy}>导出完整 JSON</button><button className="btn ghost" type="button" onClick={() => void importData()} disabled={busy || backupRunning}>导入 JSON</button></div></SettingRow>
              <SettingRow label="兼容版作品 JSON" desc="用于旧版或作品交换，仅包含作品字段；旧版 JSON 仍可从上方导入并合并重复作品"><button className="btn ghost" type="button" onClick={() => void exportData(false)} disabled={busy}>导出作品 JSON</button></SettingRow>
              {importedJsonPath && <SettingRow label="已恢复的独立资料库" desc={importedJsonPath}><button className="btn ghost" disabled={busy || backupRunning} onClick={() => void (async () => { setBusy(true); try { await openLibrary(importedJsonPath); await reload(); await refresh(); setImportedJsonPath(''); setMessage('已打开从完整 JSON 恢复的资料库'); } catch(e) { setMessage(String(e)); } finally { setBusy(false); } })()}>打开恢复的资料库</button></SettingRow>}
              <SettingRow label="CSV 表格" desc="导出作品列表，可在 Excel 中查看和整理"><button className="btn ghost" type="button" onClick={() => void exportCsv()} disabled={busy}>导出 CSV</button></SettingRow>
            </section>
            <details className="glass settings-section settings-danger-zone"><summary>高级操作<span>清空作品记录</span></summary><div className="settings-danger-body"><SettingRow label="清空全部作品" desc="删除作品、关联动态与游玩会话，执行前创建完整安全快照"><button className="btn danger" type="button" onClick={() => void getLibraryInfo().then(library => { setClearLibrary(library); setConfirmClear(true); }).catch(e => setMessage(String(e)))} disabled={busy || backupRunning}>清空全部数据</button></SettingRow></div></details>
          </>}
          {section === 'network' && <>
            <section className="glass settings-section">
          <h2>搜索与图片</h2>
          <SettingRow label="API 搜索数量" desc="每次搜索最多返回的结果数（10-50）">
            <input aria-label="API 搜索数量"
              className="input input-sm"
              type="number"
              min={10}
              max={50}
              value={settings.searchLimit}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10);
                if (!Number.isNaN(n)) patch('searchLimit', Math.min(50, Math.max(10, n)));
              }}
            />
          </SettingRow>
          <SettingRow label="自动下载封面" desc="API 导入时把封面保存到本地（更稳定）">
            <Toggle label="自动下载封面" checked={settings.downloadCovers} onChange={(v) => patch('downloadCovers', v)} />
          </SettingRow>

        </section>
            <section className="glass settings-section">
          <h2>网络连接</h2>
          <SettingRow label="代理模式" desc="auto 使用系统代理，失败自动回退直连">
            <select aria-label="代理模式" className="select select-sm" value={settings.proxyMode} onChange={(e) => patch('proxyMode', e.target.value as ProxyMode)}>
              {(Object.keys(PROXY_LABELS) as ProxyMode[]).map((k) => (
                <option key={k} value={k}>{PROXY_LABELS[k]}</option>
              ))}
            </select>
          </SettingRow>
          {settings.proxyMode === 'custom' && (
            <SettingRow label="代理地址" desc="例如 http://127.0.0.1:7890">
              <input aria-label="代理地址" className="input input-sm" value={settings.proxyUrl} placeholder="http://127.0.0.1:7890" onChange={(e) => patch('proxyUrl', e.target.value)} />
            </SettingRow>
          )}
          <SettingRow label="Bangumi API 地址" desc="网络受限时可填镜像地址">
            <input aria-label="Bangumi API 地址" className="input input-sm" value={settings.bangumiApiBase} onChange={(e) => patch('bangumiApiBase', e.target.value)} />
          </SettingRow>
          <SettingRow label="VNDB API 地址" desc="网络受限时可填镜像地址">
            <input aria-label="VNDB API 地址" className="input input-sm" value={settings.vndbApiBase} onChange={(e) => patch('vndbApiBase', e.target.value)} />
          </SettingRow>
        </section>
            <section className="glass settings-section"><div className="settings-card-head"><div><h2>图片与缓存维护</h2><p>集中管理本地作品封面与追番日历缓存。</p></div></div>
              <SettingRow label="补全本地封面" desc="按在线地址下载缺失图片，已有本地文件会保留"><button className="btn ghost" type="button" onClick={() => void cacheCovers()} disabled={busy || !settings.downloadCovers}>缓存封面</button></SettingRow>
              <details className="settings-disclosure"><summary>清理缓存</summary><SettingRow label="清除本地缓存" desc="移除作品封面和日历缓存，保留在线地址；离线时可能无法显示图片"><button className="btn ghost" type="button" onClick={() => setConfirmClearCache(true)} disabled={busy || backupRunning}>清除缓存</button></SettingRow></details>
            </section>
          </>}
          {section === 'about' && <section className="glass settings-section">
          <h2>关于</h2>
          <SettingRow label="版本" desc="ACG 记录 - 个人 ACG 作品管理">
            <span className="setting-static">v{pkg.version}</span>
          </SettingRow>
          <SettingRow
            label="检查更新"
            desc={updateInfo ? (updateInfo.isNewer ? `发现新版本 ${updateInfo.latestVersion}` : updateInfo.latestVersion ? `已是最新版本（${updateInfo.latestVersion}）` : '未获取到版本信息') : '通过 GitHub Release 检查最新版本'}
          >
            <div className="setting-btns">
              <button className="btn ghost" type="button" onClick={() => void doCheckUpdate()} disabled={updating}>
                {updating ? '检查中…' : '检查'}
              </button>
              {updateInfo?.isNewer && updateInfo.htmlUrl && (
                <button className="btn ghost" type="button" onClick={() => void openExternal(updateInfo.htmlUrl)}>
                  打开下载页
                </button>
              )}
            </div>
          </SettingRow>

          <SettingRow label="技术栈" desc="Tauri 2 · React 18 · TypeScript · SQLite" />
        </section>}
        </div>
      </div>

      <GlassModal open={!!jsonImport} onClose={() => setJsonImport(null)} dismissible={!busy} title="预览完整 JSON 导入">
        <div className="tracking-dialog-content">
          <p>将在所选位置创建独立子目录，保留当前资料库。作品 ID 与相互关联完整保留，新副本使用独立资料库标识。</p>
          <p>JSON 不含封面和背景图片文件。跨设备迁移图片请使用完整资料库备份。</p>
          <table className="json-preview-table"><thead><tr><th>记录类型</th><th>当前库</th><th>导入副本</th></tr></thead><tbody>{jsonImport && Object.entries(jsonImport.preview.counts).map(([name, count]) => <tr key={name}><th>{({works:'作品',settings:'设置',activity_log:'动态',play_sessions:'游玩会话',active_timers:'进行中的计时',progress_tracks:'明细清单',progress_items:'进度明细',series_groups:'系列',series_members:'系列成员',work_relations:'作品关联',work_trash:'回收站与暂存恢复',work_changes:'撤销记录',library_meta:'资料库信息'} as Record<string,string>)[name] || name}</th><td>{jsonImport.preview.currentCounts[name] ?? 0}</td><td>{count}</td></tr>)}</tbody></table>
        </div>
        <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setJsonImport(null)}>取消</button><button className="btn primary" disabled={busy} onClick={() => void confirmJsonImport()}>{busy ? '正在导入…' : '选择位置并导入'}</button></div>
      </GlassModal>
      <GlassModal open={confirmRestore} onClose={() => setConfirmRestore(false)} title="恢复数据库备份">
        <p className="confirm-text">将用所选备份替换当前作品、设置、动态与游玩会话。</p>
        {preview && <>
          <p>{preview.warning}</p>
          <table><thead><tr><th>数据</th><th>当前</th><th>备份</th></tr></thead><tbody>
            {Object.entries({ works: '作品', activity_log: '动态', play_sessions: '游玩会话', settings: '设置' }).map(([key, label]) => <tr key={key}><td>{label}</td><td>{preview.current[key]}</td><td>{preview.backup[key]}</td></tr>)}
          </tbody></table>
          <p>备份范围：{backupModeLabel(preview.mode)}</p>
          <p>备份版本：{restoreTarget?.appVersion || '旧版本未知'} · 本地文件{preview.verified ? '校验通过' : '无历史校验值'}</p>
        </>}
        <div className="modal-foot">
          <button className="btn ghost" type="button" onClick={() => setConfirmRestore(false)}>取消</button>
          <button className="btn danger" type="button" onClick={() => void doRestore()} disabled={!preview}>确认恢复</button>
        </div>
      </GlassModal>

      <GlassModal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="删除普通备份">
        <p>删除 {deleteTarget?.name} 及其附属文件，共 {formatBytes(deleteTarget?.totalSize || 0)}。此操作无法撤销。</p>
        <div className="modal-foot"><button className="btn ghost" onClick={() => setConfirmDelete(false)}>取消</button><button className="btn danger" onClick={() => void doDeleteBackup()}>确认删除</button></div>
      </GlassModal>
      <GlassModal open={confirmClearCache} onClose={() => setConfirmClearCache(false)} title="清除本地缓存">
        <p className="confirm-text">将删除全部作品的本地封面文件、清空本地路径，并同时删除日历本地缓存；在线地址会保留，封面仍可正常显示（需联网）。确定继续吗？</p>
        <div className="modal-foot">
          <button className="btn ghost" type="button" onClick={() => setConfirmClearCache(false)}>取消</button>
          <button className="btn danger" type="button" onClick={() => void clearCoverCache()}>确认清除</button>
        </div>
      </GlassModal>

      <GlassModal open={confirmClear} onClose={() => setConfirmClear(false)} title="清空全部数据">
        <p className="confirm-text">确定要删除全部作品、动态与游玩会话吗？执行前会自动保存安全备份。</p>
        <div className="modal-foot">
          <button className="btn ghost" type="button" onClick={() => setConfirmClear(false)}>取消</button>
          <button className="btn danger" type="button" onClick={() => void doClear()}>确认清空</button>
        </div>
      </GlassModal>
    </div>
  );
}
