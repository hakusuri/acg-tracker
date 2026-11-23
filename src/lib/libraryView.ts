import type { Category, Season, Status } from '../types';
import type { SortKey } from './settings';

export const LIBRARY_BATCH = 120;
export interface LibraryView {
  category: Category | 'all'; status: Status | 'all'; year: number | 'all'; season: Season | 'all';
  search: string; tagFilter: string; sort: SortKey; visible: number; scrollY: number;
}
export const emptyLibraryView = (sort: SortKey): LibraryView => ({ category:'all',status:'all',year:'all',season:'all',search:'',tagFilter:'all',sort,visible:LIBRARY_BATCH,scrollY:0 });
const key = (libraryId: string) => `acg:library-view:v1:${encodeURIComponent(libraryId)}`;
export function loadLibraryView(store: Storage | null, libraryId: string, sort: SortKey): LibraryView {
  const fallback=emptyLibraryView(sort);
  try {
    const raw=store?.getItem(key(libraryId)); if (!raw) return fallback;
    const value=JSON.parse(raw) as LibraryView;
    return {
      category:['all','anime','manga','light_novel','galgame'].includes(value.category)?value.category:'all',
      status:['all','planned','watching','completed','on_hold','dropped'].includes(value.status)?value.status:'all',
      year:Number.isInteger(value.year)&&Number(value.year)>=1&&Number(value.year)<=9999?value.year:'all',
      season:['all','winter','spring','summer','autumn'].includes(value.season)?value.season:'all',
      search:typeof value.search==='string'?value.search.slice(0,1000):'', tagFilter:typeof value.tagFilter==='string'?value.tagFilter.slice(0,1000):'all',
      sort:['created_desc','created_asc','year_desc','year_asc','rating_desc','title'].includes(value.sort)?value.sort:sort,
      visible:Number.isInteger(value.visible)?Math.min(100_000,Math.max(LIBRARY_BATCH,value.visible)):LIBRARY_BATCH,
      scrollY:Number.isFinite(value.scrollY)?Math.max(0,Math.min(10_000_000,value.scrollY)):0,
    };
  } catch { return fallback; }
}
export function saveLibraryView(store: Storage | null, libraryId: string, value: LibraryView): void {
  try { store?.setItem(key(libraryId),JSON.stringify(value)); } catch { /* Navigation works when session storage is unavailable. */ }
}
