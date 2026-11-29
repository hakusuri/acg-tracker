import { useEffect, useRef, useState } from 'react';
import GlassModal from './GlassModal';
import type { LibraryInfo } from '../lib/db';
import { deleteView, listSavedViews, saveView } from '../lib/organize';
import type { SavedFilters, SavedView } from '../lib/organize';

export default function SavedViews({ info, filters, onApply }: { info: LibraryInfo; filters: SavedFilters; onApply: (filters: SavedFilters) => void }) {
  const [views, setViews] = useState<SavedView[]>([]), [open, setOpen] = useState(false);
  const [name, setName] = useState(''), [editing, setEditing] = useState<SavedView | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const request = useRef(0);
  const refresh = async () => {
    const token = ++request.current;
    try { const rows = await listSavedViews(info); if (token === request.current) { setViews(rows); setError(''); } }
    catch (e) { if (token === request.current) setError(String(e)); }
  };
  useEffect(() => { void refresh(); return () => { request.current++; }; }, [info.libraryId, info.generation]);
  const submit = async () => {
    setBusy(true); setError('');
    try { await saveView(info, name, filters, editing?.id); await refresh(); setEditing(null); setName(''); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const remove = async (id: number) => {
    setBusy(true); setError('');
    try { await deleteView(info, id); setConfirmDelete(null); if (editing?.id === id) { setEditing(null); setName(''); } await refresh(); }
    catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const selected = views.find(v => Object.entries(filters).every(([k, value]) => v.filters[k as keyof SavedFilters] === value));
  return <>
    <div className="saved-views-bar">
      <label className="saved-views-label">智能收藏夹<select className="select select-sm" aria-label="智能收藏夹" value={selected?.id ?? ''} onChange={e => { const v = views.find(v => v.id === Number(e.target.value)); if (v) onApply(v.filters); }}><option value="">选择已保存的筛选</option>{views.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      <button className="btn ghost btn-sm" onClick={() => { setEditing(null); setName(''); setOpen(true); }}>保存／管理筛选</button>
      {error && !open && <span className="msg-error" role="alert">{error}<button className="text-button" onClick={() => void refresh()}>重试</button></span>}
    </div>
    <GlassModal open={open} title="智能收藏夹" onClose={() => setOpen(false)} dismissible={!busy} wide>
      <div className="saved-views-content">
        <p className="dim">保存当前分类、状态、年份、季度、标签、关键词和排序。以后打开收藏夹时，会自动显示符合条件的作品。收藏夹随资料库备份与迁移。</p>
        {error && <p className="msg msg-error" role="alert">{error}</p>}
        <div className="saved-view-create"><label>收藏夹名称<input className="input" aria-label="收藏夹名称" value={name} maxLength={60} placeholder="例如：本季在看" disabled={busy} onChange={e => setName(e.target.value)} /></label><button className="btn primary" disabled={busy || !name.trim()} onClick={() => void submit()}>{editing ? '更新为当前筛选' : '保存当前筛选'}</button>{editing && <button className="btn ghost" disabled={busy} onClick={() => { setEditing(null); setName(''); }}>取消编辑</button>}</div>
        <div className="recovery-list">{views.map(v => <div key={v.id} className="recovery-row">
          <strong>{v.name}</strong><div className="organize-row-actions">
            <button className="btn ghost btn-sm" disabled={busy} onClick={() => { onApply(v.filters); setOpen(false); }}>应用</button>
            <button className="btn ghost btn-sm" disabled={busy} onClick={() => { setEditing(v); setName(v.name); setConfirmDelete(null); }}>编辑</button>
            <button className="btn ghost btn-sm" disabled={busy} onClick={() => setConfirmDelete(v.id)}>删除</button>
            {confirmDelete === v.id && <><span>仅删除收藏夹？</span><button className="btn danger btn-sm" disabled={busy} onClick={() => void remove(v.id)}>确认删除</button><button className="btn ghost btn-sm" disabled={busy} onClick={() => setConfirmDelete(null)}>取消</button></>}
          </div>
        </div>)}</div>
      </div>
      <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setOpen(false)}>关闭</button></div>
    </GlassModal>
  </>;
}
