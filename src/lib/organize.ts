import { emitWorksChanged, storage } from './db';
import type { LibraryInfo } from './db';
import type { LibraryView } from './libraryView';
import type { ActivityEntry, WorkCard } from '../types';

export type SavedFilters = Pick<LibraryView, 'category' | 'status' | 'year' | 'season' | 'search' | 'tagFilter' | 'sort'>;
export interface SavedView { id: number; name: string; filters: SavedFilters }
export interface TrashEntry { id: number; work_id: number; title: string; deleted_at: string }
export interface ChangeEntry { id: number; label: string; title: string; count: number; created_at: string }
export interface ActivityPage { items: ActivityEntry[]; next: { id: number; created_at: string } | null }
export interface ActivityQuery { search: string; action: string; from: string; to: string }
export const libraryContext = (info: LibraryInfo) => ({ expectedLibraryId: info.libraryId, expectedGeneration: info.generation });
export const listSavedViews = (info: LibraryInfo) => storage<SavedView[]>('list_saved_views', libraryContext(info));
export async function saveView(info: LibraryInfo, name: string, filters: SavedFilters, id?: number): Promise<void> {
  await storage('save_view', { ...libraryContext(info), name, filters, id });
}
export async function deleteView(info: LibraryInfo, id: number): Promise<void> {
  await storage('delete_view', { ...libraryContext(info), id });
}
export const listTrash = (info: LibraryInfo, offset = 0) => storage<TrashEntry[]>('list_trash', { ...libraryContext(info), offset });
export const listChanges = (info: LibraryInfo, offset = 0) => storage<ChangeEntry[]>('list_changes', { ...libraryContext(info), offset });
export async function restoreWork(info: LibraryInfo, id: number): Promise<{ id: number; pending: number }> {
  const result = await storage<{ id: number; pending: number }>('restore_work', { ...libraryContext(info), id }); emitWorksChanged(); return result;
}
export async function undoChange(info: LibraryInfo, id: number): Promise<void> {
  await storage('undo_change', { ...libraryContext(info), id }); emitWorksChanged();
}
export async function batchUpdate(info: LibraryInfo, works: WorkCard[], patch: Record<string, unknown>, tags: string): Promise<void> {
  if (works.some(w => w.library_id !== info.libraryId || w.library_generation !== info.generation)) throw Error('资料库已切换，请重新选择作品');
  await storage('batch_update', { ...libraryContext(info), items: works.map(w => ({ id: w.id, revision: w.revision })), patch, tags }); emitWorksChanged();
}
/** Convert local calendar days to an inclusive-start/exclusive-end UTC range (DST aware). */
export function activityDateRange(from: string, to: string): { from: string; to: string } {
  const date = (value: string, end: boolean) => {
    if (!value) return '';
    const [y, m, d] = value.split('-').map(Number);
    const result = new Date(0); result.setFullYear(y, m - 1, d); result.setHours(0, 0, 0, 0);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || result.getFullYear() !== y || result.getMonth() !== m - 1 || result.getDate() !== d) throw Error('日期无效');
    if (end) result.setDate(result.getDate() + 1);
    return result.toISOString();
  };
  if (from && to && from > to) throw Error('开始日期不能晚于结束日期');
  return { from: date(from, false), to: date(to, true) };
}
export const searchActivity = (info: LibraryInfo, query: ActivityQuery, cursor: ActivityPage['next'] = null) =>
  storage<ActivityPage>('search_activity', { ...libraryContext(info), ...query, ...activityDateRange(query.from, query.to), cursor, limit: 100 });
