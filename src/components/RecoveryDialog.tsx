import { useEffect, useRef, useState } from 'react';
import GlassModal from './GlassModal';
import { getLibraryInfo } from '../lib/db';
import type { LibraryInfo } from '../lib/db';
import { listTrash, listChanges, restoreWork, undoChange } from '../lib/organize';
import type { TrashEntry, ChangeEntry } from '../lib/organize';

export default function RecoveryDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<'trash' | 'undo'>('trash');
  const [items, setItems] = useState<Array<TrashEntry | ChangeEntry>>([]);
  const [info, setInfo] = useState<LibraryInfo | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [more, setMore] = useState(false), [loading, setLoading] = useState(true);
  const request = useRef(0);
  const load = async (offset = 0) => {
    const token = ++request.current; setLoading(true); setError('');
    try {
      const current = await getLibraryInfo();
      const rows = await (tab === 'trash' ? listTrash(current, offset) : listChanges(current, offset));
      if (token !== request.current) return;
      setInfo(current); setItems(old => offset ? [...old, ...rows] : rows); setMore(rows.length === (tab === 'trash' ? 100 : 50));
    } catch (e) { if (token === request.current) setError(String(e)); }
    finally { if (token === request.current) setLoading(false); }
  };
  useEffect(() => { setItems([]); setNotice(''); void load(); return () => { request.current++; }; }, [tab]);
  const apply = async (id: number) => {
    if (!info) return; setBusy(true); setError(''); setNotice('');
    try {
      if (tab === 'trash') {
        const result = await restoreWork(info, id);
        setNotice(`作品及其历史记录已恢复。${result.pending ? `库中还有 ${result.pending} 项关联暂未接回，原始信息已保留。` : ''}`);
      } else { await undoChange(info, id); setNotice('修改已撤销。'); }
      await load();
    } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <GlassModal open title="整理与恢复" onClose={onClose} wide dismissible={!busy}>
    <div className="recovery-content">
      <div className="filter-group" role="group" aria-label="恢复类型">
        <button className={`chip ${tab === 'trash' ? 'active' : ''}`} disabled={busy} onClick={() => setTab('trash')}>回收站</button>
        <button className={`chip ${tab === 'undo' ? 'active' : ''}`} disabled={busy} onClick={() => setTab('undo')}>撤销修改</button>
      </div>
      <p className="dim">{tab === 'trash' ? '删除的作品保留在当前资料库中，随数据库一起备份；不会自动清空。恢复时会找回游玩记录和原有关联动态。' : '支持撤销本次升级后的编辑、进度更新和批量整理。相关字段已有后续修改时，会保留当前数据并提示冲突。'}</p>
      {error && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" disabled={busy || loading} onClick={() => void load()}>重新加载</button></div>}
      {notice && <p role="status" className="msg">{notice}</p>}
      {!loading && !items.length && <p className="empty-state">{tab === 'trash' ? '回收站是空的' : '暂无可撤销的修改'}</p>}
      <div className="recovery-list">{items.map(item => <div className="recovery-row" key={item.id}>
        <div><strong>{'work_id' in item ? item.title : `${item.label} · ${item.title}${item.count > 1 ? ` 等 ${item.count} 部作品` : ''}`}</strong><small className="dim">{new Date('deleted_at' in item ? item.deleted_at : item.created_at).toLocaleString('zh-CN')}</small></div>
        <button className="btn ghost btn-sm" disabled={busy || loading} onClick={() => void apply(item.id)}>{tab === 'trash' ? '恢复作品' : '撤销此次修改'}</button>
      </div>)}</div>
      {loading && <p role="status">正在加载…</p>}
      {more && <button className="btn ghost" disabled={busy || loading} onClick={() => void load(items.length)}>加载更多记录</button>}
    </div>
    <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={onClose}>关闭</button></div>
  </GlassModal>;
}
