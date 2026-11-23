import type { WorkInput } from '../types';

export interface WorkDraft { version: 1; baseline: string; form: WorkInput; updatedAt: string }
export function draftBaseline(form: WorkInput): string {
  const { library_id: _id, library_generation: _generation, ...values } = form;
  return JSON.stringify(Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))));
}
export function draftKey(libraryId: string, id?: number): string {
  return `acg:work-draft:v1:${encodeURIComponent(libraryId)}:${id ?? 'new'}`;
}
export function readDraft(store: Storage, key: string): WorkDraft | null {
  const text = store.getItem(key);
  if (!text) return null;
  const draft = JSON.parse(text) as WorkDraft;
  const form = draft?.form;
  if (draft.version !== 1 || typeof draft.baseline !== 'string' || typeof draft.updatedAt !== 'string' || !form ||
    typeof form.title !== 'string' || !['anime','manga','light_novel','galgame'].includes(form.category) ||
    !['planned','watching','completed','on_hold','dropped'].includes(form.status)) throw Error('草稿格式无效，原草稿已保留');
  const strings = ['synopsis','tags','notes','cover_path','cover_url','links','source','game_path','vndb_id','start_date','end_date'];
  const numbers = ['year','total_count','current_count','rating','my_rating','playtime_minutes','bangumi_id','mal_id','anilist_id','revision'];
  const values = form as unknown as Record<string, unknown>;
  if (strings.some(key => values[key] != null && typeof values[key] !== 'string') ||
    numbers.some(key => values[key] != null && (typeof values[key] !== 'number' || !Number.isFinite(values[key])))) throw Error('草稿字段无效，原草稿已保留');
  return draft;
}
export function writeDraft(store: Storage, key: string, baseline: WorkInput, form: WorkInput): void {
  const draft: WorkDraft = { version: 1, baseline: draftBaseline(baseline), form, updatedAt: new Date().toISOString() };
  store.setItem(key, JSON.stringify(draft));
}
