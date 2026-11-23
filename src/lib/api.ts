import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { changeLibrary, restoreLibrary, storage } from './db';
import type { BackupInfo, BackupMode, BackupPreview, BackupStatus, BangumiItem, CalendarDay, UpdateCheck, VndbItem } from '../types';

export interface ApiRequestConfig {
  limit: number;
  apiBase: string;
  proxyMode: string;
  proxyUrl: string;
}

export interface CoverDownloadConfig {
  proxyMode: string;
  proxyUrl: string;
  dataDir: string;
}

export const searchBangumi = (keyword: string, types: number[], cfg: ApiRequestConfig) =>
  invoke<BangumiItem[]>('search_bangumi', {
    keyword,
    types,
    limit: cfg.limit,
    apiBase: cfg.apiBase,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
  });

export const searchVndb = (keyword: string, cfg: ApiRequestConfig) =>
  invoke<VndbItem[]>('search_vndb', {
    keyword,
    limit: cfg.limit,
    apiBase: cfg.apiBase,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
  });

export const fetchBangumiCalendar = (cfg: { apiBase: string; proxyMode: string; proxyUrl: string }) =>
  invoke<CalendarDay[]>('fetch_bangumi_calendar', {
    apiBase: cfg.apiBase,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
  });

export const fetchBangumiSubject = (subjectId: number, cfg: { apiBase: string; proxyMode: string; proxyUrl: string }) =>
  invoke<BangumiItem>('fetch_bangumi_subject', {
    subjectId,
    apiBase: cfg.apiBase,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
  });

export const launchGame = (path: string) => invoke<void>('launch_game', { path });

export const gamesRunning = (paths: string[]) => invoke<boolean[]>('games_running', { paths });

export const readCalendarCache = (dataDir: string) => invoke<string | null>('read_calendar_cache', { dataDir });
export const writeCalendarCache = (dataDir: string, json: string) => invoke<void>('write_calendar_cache', { dataDir, json });
export const deleteCalendarCache = async (dataDir: string) => {
  window.dispatchEvent(new Event('calendar-cache-cleared'));
  await invoke<void>('delete_calendar_cache', { dataDir });
};
export const downloadCalendarCover = (url: string, cfg: CoverDownloadConfig) =>
  invoke<string>('download_calendar_cover', {
    url,
    dataDir: cfg.dataDir,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
  });

export const downloadCover = (url: string, cfg: CoverDownloadConfig) =>
  invoke<string>('download_cover', {
    url,
    proxyMode: cfg.proxyMode,
    proxyUrl: cfg.proxyUrl,
    dataDir: cfg.dataDir,
  });

export const saveBackground = (sourcePath: string, dataDir: string) => invoke<string>('save_background', { sourcePath, dataDir });
export const deleteBackground = (path: string, _dataDir: string) => storage<void>('delete_asset', { path, kind: 'backgrounds' });
export const deleteCoverFile = (path: string, _dataDir: string) => storage<void>('delete_asset', { path, kind: 'covers' });

export const saveCover = (sourcePath: string, dataDir: string) =>
  invoke<string>('save_cover', { sourcePath, dataDir });

export const getDataDir = () => invoke<string>('get_data_dir');
export const openDataDir = (dataDir: string) => invoke<void>('open_data_dir', { dataDir });
export const backupDatabase = (keep: number, _dataDir: string, mode: BackupMode = 'full') => storage<string>('backup', { keep, mode });
export const listBackups = (_dataDir: string) => storage<BackupInfo[]>('list_backups');
export const startBackup = (keep: number, mode: BackupMode = 'full') => storage<BackupStatus>('start_backup', { keep, mode });
export const getBackupStatus = () => storage<BackupStatus | null>('backup_status');
export const cancelBackup = () => storage<void>('cancel_backup');
export const previewBackup = (path: string) => storage<BackupPreview>('preview_backup', { path });
export const deleteBackup = (path: string) => storage<void>('delete_backup', { path });
export const restoreBackup = (backupPath: string, _dataDir: string, context?: BackupPreview) => restoreLibrary(backupPath, context);
export const deleteAllCovers = (_dataDir: string) => storage<number>('clear_cover_files');

export const allowAssetDir = (dir: string) => invoke<void>('allow_asset_dir', { dir });
export const pathExists = (path: string) => invoke<boolean>('path_exists', { path });
export const checkUpdate = (currentVersion: string, feedUrl: string) => invoke<UpdateCheck>('check_update', { currentVersion, feedUrl });
export const getBootstrapDataDir = () => invoke<string>('get_bootstrap_data_dir');
export const ensureDataDir = (dir: string) => invoke<void>('ensure_data_dir', { dir });
export const migrateDataDir = (newDir: string) => changeLibrary(newDir, 'move');
export const openLibrary = (directory: string) => changeLibrary(directory, 'open');
export const exportLibrary = (directory: string) => storage<string>('export_library', { directory });

export const toAssetUrl = (path: string) => convertFileSrc(path);
export const openExternal = (url: string) => openUrl(url);
