import { storage } from './db';
import type { LibraryInfo } from './db';

export interface FullJson {
  app: 'acg-tracker'; version: 3; kind: 'library-snapshot'; exportedAt: number;
  schemaVersion: number; counts: Record<string, number>;
  database: { encoding: 'hex'; sha256: string; data: string };
}
export interface JsonPreview { counts: Record<string, number>; currentCounts: Record<string, number>; schemaVersion: number; token: string }
const context = (library: LibraryInfo) => ({ expectedLibraryId: library.libraryId, expectedGeneration: library.generation });
export const exportFullJson = (library: LibraryInfo) => storage<FullJson>('export_json_library', context(library));
export const previewFullJson = (payload: unknown, library: LibraryInfo) => storage<JsonPreview>('preview_json_library', { payload, ...context(library) });
export const importFullJson = (payload: unknown, preview: JsonPreview, directory: string, library: LibraryInfo) =>
  storage<{ directory: string; counts: Record<string, number> }>('import_json_library', { payload, previewToken: preview.token, directory, ...context(library) });
