import { emitWorksChanged, storage } from './db';
import type { Work } from '../types';

export interface HealthIssue { code: string; severity: 'warning' | 'error'; message: string; workId: number | null; title: string; field: string; relatedWorkIds: number[] }
export interface HealthReport { libraryId: string; generation: number; checkedAt: number; works: number; integrityOk: boolean; issueCount: number; issueCounts: Record<string,number>; truncated: boolean; issues: HealthIssue[]; readOnly: true }
export interface RepairPlan { id: number; title: string; revision: number; token: string; patch: Record<string, unknown>; changes: Array<{field: string; before: unknown; after: unknown}> }
export const checkLibraryHealth = () => storage<HealthReport>('health_check');
export const inspectHealthWork = (id: number, report: HealthReport) => storage<Work | null>('get_work', { id, expectedLibraryId: report.libraryId, expectedGeneration: report.generation });
const context = (work: Work) => ({ id: work.id, expectedLibraryId: work.library_id, expectedGeneration: work.library_generation, expectedRevision: work.revision });
export const previewRepair = (work: Work, patch: Record<string, unknown>) => storage<RepairPlan>('preview_repair', { ...context(work), patch });
export async function applyRepair(work: Work, plan: RepairPlan): Promise<void> {
  await storage('apply_repair', { ...context(work), patch: plan.patch, previewToken: plan.token });
  emitWorksChanged();
}
