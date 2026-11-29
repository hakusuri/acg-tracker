import { emitWorksChanged, storage } from './db';
import type { LibraryInfo } from './db';
import { libraryContext } from './organize';
import type { Category, Status, Work } from '../types';

export type ProgressKind = 'episode' | 'volume' | 'chapter' | 'route';
export const UNIT_LABELS: Record<ProgressKind, string> = { episode: '集', volume: '卷', chapter: '话', route: '路线' };
export interface ProgressItem { id: number; work_id: number; position: number; title: string; group_title: string; notes: string; completed: number; completed_at: string | null; completion_source: 'legacy' | 'manual' }
export interface ProgressState { enabled: boolean; workId: number; kind: ProgressKind; current: number | null; total: number | null; revision: number; libraryId: string; generation: number; items: ProgressItem[] }
export interface SeriesGroup { id: number; name: string; description: string; revision: number; updated_at: string; count?: number }
export interface SeriesMember { id: number; title: string; category: Category; status: Status; cover_path: string; cover_url?: string; position: number; note: string }
export interface SeriesState { group: SeriesGroup; members: SeriesMember[] }
export interface WorkRelation { id: number; from_work_id: number; to_work_id: number; target_id: number; kind: string; title: string; category: Category; status: Status; note: string }
export interface RelationState { relations: WorkRelation[]; series: SeriesGroup[]; pending: number }
export const RELATION_CHOICES = [ ['sequel', '对方是续作'], ['prequel', '对方是前作'], ['adaptation', '对方是本作的改编'], ['original', '对方是原作'], ['side_story', '对方是外传'], ['main_story', '对方是本篇'], ['fd', '对方是 FD'], ['main_game', '对方是本篇游戏'], ['related', '其他关联'] ] as const;
export function relationLabel(relation: WorkRelation, currentId: number): string {
  const outgoing = relation.from_work_id === currentId;
  switch (relation.kind) {
    case 'sequel': return outgoing ? '续作' : '前作';
    case 'adaptation': return outgoing ? '改编作品' : '原作';
    case 'side_story': return outgoing ? '外传' : '本篇';
    case 'fd': return outgoing ? 'FD' : '本篇游戏';
    default: return '相关作品';
  }
}
export function workContext(work: Work): Record<string, unknown> {
  if (!work.library_id || work.library_generation == null) throw Error('资料库信息缺失，请重新加载');
  return { expectedLibraryId: work.library_id, expectedGeneration: work.library_generation };
}
export const getProgress = (work: Work) => storage<ProgressState>('get_progress', { id: work.id, ...workContext(work) });
export async function changeProgress(operation: string, work: Work, state: ProgressState, args: Record<string, unknown>): Promise<void> {
  if (state.workId !== work.id || state.libraryId !== work.library_id || state.generation !== work.library_generation) throw Error('作品或资料库已切换，请重新加载');
  await storage(operation, { id: work.id, ...workContext(work), expectedRevision: state.revision, ...args }); emitWorksChanged();
}
export const getRelations = (work: Work) => storage<RelationState>('get_relations', { workId: work.id, ...workContext(work) });
export async function changeRelation(operation: string, work: Work, args: Record<string, unknown>): Promise<void> {
  await storage(operation, { workId: work.id, ...workContext(work), ...args }); emitWorksChanged();
}
export const listSeries = (info: LibraryInfo) => storage<SeriesGroup[]>('list_series', libraryContext(info));
export const getSeries = (info: LibraryInfo, id: number) => storage<SeriesState>('get_series', { id, ...libraryContext(info) });
export async function changeSeries(operation: string, info: LibraryInfo, args: Record<string, unknown>): Promise<number | null> {
  const result = await storage<number | null>(operation, { ...libraryContext(info), ...args }); emitWorksChanged(); return result;
}
export function completionDate(value: string | null): string {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
