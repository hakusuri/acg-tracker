import { invoke } from '@tauri-apps/api/core';
import type { ActivityEntry, PlaySession, Work, WorkCard, WorkInput, WorkStats } from '../types';

/** Mutations commit as one transaction, serialized with file maintenance in Rust. */
export const storage = <T>(operation: string, args: Record<string, unknown> = {}) =>
  invoke<T>('storage_command', { operation, args });
export interface LibraryInfo { libraryId: string; directory: string; generation: number; schemaVersion: number }
export const getLibraryInfo = () => storage<LibraryInfo>('info');

export function emitWorksChanged(): void { window.dispatchEvent(new CustomEvent('works-changed')); }
export function onWorksChanged(cb: () => void): () => void {
  window.addEventListener('works-changed', cb);
  return () => window.removeEventListener('works-changed', cb);
}
export const listWorks = () => storage<Work[]>('list_works');
export const listWorkCards = () => storage<WorkCard[]>('list_work_cards');
export const getWorkStats = () => storage<WorkStats>('work_stats');
export const getWork = (id: number) => storage<Work | null>('get_work', { id });
export const listActivity = (limit = 300) => storage<ActivityEntry[]>('list_activity', { limit });
export const listActivityByWork = (workId: number, limit = 10) => storage<ActivityEntry[]>('list_activity', { workId, limit });
export const listPlaySessions = (workId: number, limit = 10) => storage<PlaySession[]>('list_sessions', { workId, limit });

export function workToInput(w: Work): WorkInput {
  const { id: _id, created_at: _created, updated_at: _updated, progress_detail: _detail, ...input } = w;
  return input;
}
export async function insertWork(input: WorkInput): Promise<number> {
  const id = await storage<number>('insert_work', { input }); emitWorksChanged(); return id;
}
export async function updateWork(id: number, input: WorkInput): Promise<void> {
  const { revision, library_id, library_generation, ...patch } = input;
  await storage('update_work', { id, patch, expectedRevision: revision, expectedLibraryId: library_id, expectedGeneration: library_generation }); emitWorksChanged();
}
export async function updateCover(id: number, coverPath: string, original: Work): Promise<void> {
  await storage('update_work', { id, patch: { cover_path: coverPath }, expectedLibraryId: original.library_id, expectedGeneration: original.library_generation }); emitWorksChanged();
}
export async function incrementProgress(id: number, original: Pick<Work, 'library_id' | 'library_generation'>): Promise<void> {
  await storage('increment_progress', { id, expectedLibraryId: original.library_id, expectedGeneration: original.library_generation }); emitWorksChanged();
}
export async function deleteWork(id: number, original: Work): Promise<void> {
  await storage('delete_work', { id, expectedRevision: original.revision, expectedLibraryId: original.library_id, expectedGeneration: original.library_generation }); emitWorksChanged();
}
export async function clearWorks(context: LibraryInfo): Promise<void> {
  await storage('clear_works', { expectedLibraryId: context.libraryId, expectedGeneration: context.generation }); emitWorksChanged();
}
export type ImportResult = 'inserted' | 'merged' | 'skipped';
export async function importWork(input: WorkInput): Promise<ImportResult> {
  const result = await storage<{ id: number; result: ImportResult }>('import_work', { input });
  emitWorksChanged(); return result.result;
}
export async function upsertBySourceId(input: WorkInput): Promise<{ id: number; merged: boolean }> {
  const result = await storage<{ id: number; result: ImportResult }>('import_work', { input });
  emitWorksChanged(); return { id: result.id, merged: result.result !== 'inserted' };
}
export interface ImportCounts { inserted: number; merged: number; skipped: number }
export async function importRecords(payload: unknown, context: LibraryInfo): Promise<ImportCounts> {
  const counts = await storage<ImportCounts>('import_records', { payload, expectedLibraryId: context.libraryId, expectedGeneration: context.generation }); emitWorksChanged(); return counts;
}
export const exportRecords = () => storage<{ app: string; version: number; exportedAt: string; works: Work[] }>('export_records');
export async function finishPlaySession(workId: number, startedAt: string, endedAt: string, durationSeconds: number, sessionKey: string): Promise<void> {
  await storage('finish_session', { workId, startedAt, endedAt, durationSeconds, sessionKey }); emitWorksChanged();
}
export function formatMinutes(mins: number): string {
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60); const r = m % 60;
  return r > 0 ? `${h} 小时 ${r} 分钟` : `${h} 小时`;
}
export const getSetting = (key: string) => storage<string | null>('get_setting', { key });
export const setSettings = (values: Record<string, string>) => storage<void>('set_settings', { values });
export const setSetting = (key: string, value: string) => setSettings({ [key]: value });
export async function changeLibrary(directory: string, mode: 'move' | 'open'): Promise<void> {
  await storage(mode === 'move' ? 'move_library' : 'open_library', { directory });
  window.dispatchEvent(new CustomEvent('library-changed')); emitWorksChanged();
}
export async function restoreLibrary(path: string, context?: { libraryId: string; generation: number }): Promise<void> {
  await storage('restore', { path, expectedLibraryId: context?.libraryId, expectedGeneration: context?.generation });
  window.dispatchEvent(new CustomEvent('library-changed')); emitWorksChanged();
}
