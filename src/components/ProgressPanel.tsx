import { useCallback, useEffect, useRef, useState } from 'react';
import GlassModal from './GlassModal';
import DraftModal from './DraftModal';
import { onWorksChanged } from '../lib/db';
import { changeProgress, completionDate, getProgress, UNIT_LABELS } from '../lib/tracking';
import type { ProgressItem, ProgressState } from '../lib/tracking';
import type { Work } from '../types';

export default function ProgressPanel({ work }: { work: Work }) {
  const [state, setState] = useState<ProgressState | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [setup, setSetup] = useState(false), [count, setCount] = useState(''), [confirmed, setConfirmed] = useState(false);
  const [search, setSearch] = useState(''), [filter, setFilter] = useState('all'), [visible, setVisible] = useState(80);
  const [editing, setEditing] = useState<{ item: ProgressItem | null; revision: number } | null>(null);
  const [title, setTitle] = useState(''), [group, setGroup] = useState(''), [notes, setNotes] = useState(''), [date, setDate] = useState(''), [removeConfirm, setRemoveConfirm] = useState(false);
  const [fill, setFill] = useState(false), [fillCount, setFillCount] = useState(''), [fillDate, setFillDate] = useState('');
  const request = useRef(0);
  const load = useCallback(async (clear = true) => {
    const token = ++request.current;
    try { const data = await getProgress(work); if (token === request.current) { setState(data); if (clear) setError(''); } }
    catch (e) { if (token === request.current) setError(String(e)); }
  }, [work.id, work.library_id, work.library_generation]);
  useEffect(() => { void load(); const off = onWorksChanged(() => void load()); return () => { request.current++; off(); }; }, [load]);
  const run = async (op: string, args: Record<string, unknown>) => {
    if (!state || busy) return false; setBusy(true); setError('');
    try { await changeProgress(op, work, state, args); await load(); return true; }
    catch (e) { setError(String(e)); await load(false); return false; } finally { setBusy(false); }
  };
  const edit = (item: ProgressItem | null) => {
    if (!state) return; setEditing({ item, revision: state.revision }); setTitle(item?.title ?? `第 ${Math.max(0, ...state.items.map(i => i.position)) + 1} ${UNIT_LABELS[state.kind]}`); setGroup(item?.group_title ?? ''); setNotes(item?.notes ?? ''); setDate(completionDate(item?.completed_at ?? null)); setRemoveConfirm(false); setError('');
  };
  const save = async () => {
    if (!editing) return;
    const patch: Record<string, unknown> = { title, group_title: group, notes };
    if (editing.item && date !== completionDate(editing.item.completed_at)) patch.completed_at = date || null;
    const ok = editing.item ? await run('update_progress_item', { itemId: editing.item.id, expectedRevision: editing.revision, patch }) : await run('add_progress_item', { expectedRevision: editing.revision, ...patch });
    if (ok) { try { localStorage.removeItem(`acg:editor-draft:v1:${work.library_id}:progress:${work.id}:${editing.item?.id ?? 'new'}`); } catch {} setEditing(null); }
  };
  const rebase = async () => {
    if (!editing || busy) return;
    setBusy(true);
    try {
      const current = await getProgress(work);
      const item = editing.item ? current.items.find(i => i.id === editing.item?.id) : null;
      if (!current.enabled || (editing.item && !item)) throw Error('进度项已被移除，草稿仍保留，请先复制内容。');
      setState(current); setEditing({item:item ?? null, revision:current.revision});
      setError('已加载当前版本并保留输入，请核对后再次保存。');
    } catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const items = state?.items.filter(i => (filter === 'all' || (filter === 'done' ? !!i.completed : !i.completed)) && `${i.title} ${i.group_title} ${i.notes}`.toLowerCase().includes(search.trim().toLowerCase())) ?? [];
  return <section id="work-progress" className="tracking-panel glass progress-panel">
    <div className="tracking-heading"><div><h2>明细进度</h2><p className="dim">逐项记录集、卷、话或角色路线，完成数量与作品库同步。</p></div>{state?.enabled && <strong className="tracking-counter">{state.current ?? 0} / {state.total ?? 0} {UNIT_LABELS[state.kind]}</strong>}</div>
    {error && !setup && !editing && !fill && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void load()}>重新加载</button></div>}
    {!state ? <p>正在加载明细…</p> : !state.enabled ? <div className="tracking-empty"><p>当前保留汇总进度：{state.current ?? 0} / {state.total ?? '未知'} {UNIT_LABELS[state.kind]}。启用清单后，可自定义标题、分组、备注和完成日期。</p><button className="btn primary" onClick={() => { setCount(String(Math.max(state.current ?? 0, state.total ?? 0, 1))); setConfirmed(false); setSetup(true); setError(''); }}>设置进度清单</button></div> : <>
      <div className="tracking-tools"><input className="input" aria-label="搜索进度项" placeholder="搜索标题、分组或备注" value={search} onChange={e => { setSearch(e.target.value); setVisible(80); }} /><select className="select" aria-label="进度完成状态" value={filter} onChange={e => { setFilter(e.target.value); setVisible(80); }}><option value="all">全部进度</option><option value="pending">未完成</option><option value="done">已完成</option></select><button className="btn ghost btn-sm" disabled={busy} onClick={() => edit(null)}>添加进度项</button><button className="btn ghost btn-sm" disabled={busy || !state.items.length} onClick={() => { setFill(true); setFillCount(String(state.current ?? 0)); setFillDate(''); setError(''); }}>补录历史进度</button></div>
      <div className="progress-item-list">{items.slice(0, visible).map(item => <div className={`progress-item ${item.completed ? 'completed' : ''}`} key={item.id}>
        <label className="progress-item-check"><input type="checkbox" disabled={busy} checked={!!item.completed} aria-label={`完成 ${item.title}`} onChange={e => void run('update_progress_item', { itemId: item.id, patch: { completed: e.target.checked } })} /><span><strong>{item.title}</strong>{item.group_title && <small className="dim">{item.group_title}</small>}</span></label>
        <span className="progress-item-date dim">{item.completed ? completionDate(item.completed_at) || '已完成 · 日期未知' : '未完成'}</span>
        <div className="tracking-row-actions"><button className="icon-btn" aria-label={`上移 ${item.title}`} disabled={busy || state.items[0]?.id === item.id} onClick={() => void run('move_progress_item', { itemId: item.id, direction: -1 })}>↑</button><button className="icon-btn" aria-label={`下移 ${item.title}`} disabled={busy || state.items[state.items.length - 1]?.id === item.id} onClick={() => void run('move_progress_item', { itemId: item.id, direction: 1 })}>↓</button><button className="btn ghost btn-sm" disabled={busy} onClick={() => edit(item)}>编辑</button></div>
      </div>)}</div>
      {!items.length && <p className="dim">没有符合条件的进度项。</p>}
      {items.length > visible && <button className="btn ghost btn-sm" onClick={() => setVisible(v => v + 80)}>继续显示进度项（{visible} / {items.length}）</button>}
    </>}
    <GlassModal open={setup} title="启用进度清单" onClose={() => setSetup(false)} dismissible={!busy}>
      <div className="tracking-dialog-content"><p>已有的 {state?.current ?? 0} 项进度会按清单顺序标记为完成，日期保留未知。之后可以逐项调整，不会推算历史完成日期。</p><label className="tracking-field">清单总项数<input className="input" aria-label="清单总项数" type="number" min={state?.current ?? 0} max={10000} value={count} onChange={e => setCount(e.target.value)} /></label><p className="dim">原总数：{state?.total ?? '未知'}；启用后的总数：{count || '—'}。作品状态、笔记与评分保持原值。</p><label className="tracking-confirm"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我已核对，旧进度可以按前 {state?.current ?? 0} 项初始化</label>{error && <p className="msg msg-error" role="alert">{error}</p>}</div>
      <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setSetup(false)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || !confirmed || count === ''} onClick={() => void (async () => { if (await run('init_progress', { count: Number(count) })) setSetup(false); })()}>{busy ? '正在保存…' : '确认启用'}</button></div>
    </GlassModal>
    <DraftModal draftKey={`${work.library_id}:progress:${work.id}:${editing?.item?.id ?? 'new'}`} values={{title,group,notes,date}} restore={v => { if(typeof v.title==='string')setTitle(v.title);if(typeof v.group==='string')setGroup(v.group);if(typeof v.notes==='string')setNotes(v.notes);if(typeof v.date==='string')setDate(v.date); }} open={!!editing} title={editing?.item ? '编辑进度项' : '添加进度项'} onClose={() => setEditing(null)} dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form"><label className="tracking-field">标题<input className="input" aria-label="进度项标题" value={title} maxLength={200} onChange={e => setTitle(e.target.value)} /></label><label className="tracking-field">分组<input className="input" aria-label="进度项分组" value={group} maxLength={100} placeholder="例如：第 1 卷、共通线、角色 A" onChange={e => setGroup(e.target.value)} /></label><label className="tracking-field">备注<textarea className="input" aria-label="进度项备注" value={notes} maxLength={5000} rows={3} onChange={e => setNotes(e.target.value)} /></label>{!!editing?.item?.completed && <label className="tracking-field">完成日期（留空表示未知）<input className="input" type="date" aria-label="进度项完成日期" value={date} onChange={e => setDate(e.target.value)} /></label>}{error && <p className="msg msg-error" role="alert">{error}</p>}{error && <button className="btn ghost btn-sm" onClick={() => void rebase()} disabled={busy}>重新加载并保留输入</button>}{removeConfirm && <p className="msg">移除此项会同步调整汇总数量，可在「整理与恢复」撤销此次修改。</p>}</div>
      <div className="modal-foot">{editing?.item && <button className="btn danger" disabled={busy} onClick={() => { if (!removeConfirm) setRemoveConfirm(true); else void (async () => { if (await run('delete_progress_item', { itemId: editing.item!.id, expectedRevision: editing.revision })) setEditing(null); })(); }}>{removeConfirm ? '确认移除此项' : '移除此项'}</button>}<button className="btn ghost" disabled={busy} onClick={() => setEditing(null)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || !title.trim()} onClick={() => void save()}>保存进度项</button></div>
    </DraftModal>
    <GlassModal open={fill} title="补录历史进度" onClose={() => setFill(false)} dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form"><p>补齐清单前 N 项中的未完成项，保留其他已完成项及原有日期。日期留空时，新增完成项的日期记为未知。</p><label className="tracking-field">清单前 N 项<input className="input" aria-label="补录前几项" type="number" min={0} max={state?.items.length ?? 0} value={fillCount} onChange={e => setFillCount(e.target.value)} /></label><label className="tracking-field">完成日期（可留空）<input className="input" type="date" aria-label="补录完成日期" value={fillDate} onChange={e => setFillDate(e.target.value)} /></label>{error && <p className="msg msg-error" role="alert">{error}</p>}</div><div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setFill(false)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || fillCount === ''} onClick={() => void (async () => { if (await run('fill_progress', { count: Number(fillCount), completed_at: fillDate || null })) setFill(false); })()}>确认补录</button></div>
    </GlassModal>
  </section>;
}
