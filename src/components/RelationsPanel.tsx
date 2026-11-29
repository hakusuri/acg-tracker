import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import GlassModal from './GlassModal';
import DraftModal from './DraftModal';
import WorkSearch from './WorkSearch';
import { onWorksChanged } from '../lib/db';
import { changeRelation, getRelations, relationLabel, RELATION_CHOICES } from '../lib/tracking';
import type { RelationState, WorkRelation } from '../lib/tracking';
import { CATEGORY_LABELS, STATUS_LABELS } from '../lib/constants';
import type { Work, WorkCard } from '../types';

export default function RelationsPanel({ work }: { work: Work }) {
  const [state, setState] = useState<RelationState | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false), [target, setTarget] = useState<WorkCard | null>(null), [kind, setKind] = useState('sequel'), [note, setNote] = useState(''), [removing, setRemoving] = useState<WorkRelation | null>(null);
  const request = useRef(0);
  const load = useCallback(async (clear = true) => {
    const token = ++request.current;
    try { const data = await getRelations(work); if (token === request.current) { setState(data); if (clear) setError(''); } }
    catch (e) { if (token === request.current) setError(String(e)); }
  }, [work.id, work.library_id, work.library_generation]);
  useEffect(() => { void load(); const off = onWorksChanged(() => void load()); return () => { request.current++; off(); }; }, [load]);
  const run = async (op: string, args: Record<string, unknown>) => {
    if (busy) return; setBusy(true); setError('');
    try { await changeRelation(op, work, args); await load(); if(op==='add_relation'){try{localStorage.removeItem(`acg:editor-draft:v1:${work.library_id}:relation:${work.id}:new`);}catch{}} setOpen(false); setRemoving(null); }
    catch (e) { setError(String(e)); await load(false); } finally { setBusy(false); }
  };
  return <section id="work-relations" className="tracking-panel glass relations-panel">
    <div className="tracking-heading"><div><h2>作品关联与系列</h2><p className="dim">关联原作、前后作与衍生作品；系列的观看顺序可单独调整。</p></div><button className="btn ghost btn-sm" onClick={() => { setOpen(true); setTarget(null); setNote(''); setKind('sequel'); setError(''); }}>添加作品关联</button></div>
    {error && !open && !removing && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void load()}>重新加载</button></div>}
    {state?.pending ? <p className="dim">有 {state.pending} 条关联暂未接回：相关作品尚未恢复，或关系存在冲突。原有关联信息已保留。</p> : null}
    <div className="relation-list">{state?.relations.map(r => <div key={r.id} className="relation-row"><span className="chip chip-static">{relationLabel(r, work.id)}</span><div><Link to={`/work/${r.target_id}`} className="relation-title">{r.title}</Link><small className="dim">{CATEGORY_LABELS[r.category]} · {STATUS_LABELS[r.status]}{r.note ? ` · ${r.note}` : ''}</small></div><button className="btn ghost btn-sm" onClick={() => { setRemoving(r); setError(''); }}>移除关联</button></div>)}</div>
    {state && !state.relations.length && <p className="dim">尚未关联其他作品。</p>}
    <div className="series-memberships"><strong>所属系列与观看顺序</strong>{state?.series.map(s => <Link className="chip" to={`/series/${s.id}`} key={s.id}>{s.name} →</Link>)}<Link className="btn ghost btn-sm" to={`/series?workId=${work.id}`}>加入／创建系列</Link></div>
    <DraftModal draftKey={`${work.library_id}:relation:${work.id}:new`} values={{target,kind,note}} restore={v => { if(v.target&&typeof v.target==='object'&&typeof (v.target as WorkCard).id==='number')setTarget(v.target as WorkCard);if(typeof v.kind==='string')setKind(v.kind);if(typeof v.note==='string')setNote(v.note); }} open={open} title="添加作品关联" onClose={() => setOpen(false)} wide dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form"><p className="dim">当前作品：《{work.title}》。关系方向以下方说明为准。</p>{target ? <div className="tracking-selected"><strong>{target.title}</strong><button className="btn ghost btn-sm" disabled={busy} onClick={() => setTarget(null)}>重新选择</button></div> : work.library_id && work.library_generation != null && <WorkSearch libraryId={work.library_id} generation={work.library_generation} exclude={[work.id]} onChoose={setTarget} />}<label className="tracking-field">对方与本作的关系<select className="select" aria-label="作品关系类型" value={kind} onChange={e => setKind(e.target.value)}>{RELATION_CHOICES.map(([k, label]) => <option value={k} key={k}>{label}</option>)}</select></label><label className="tracking-field">关联备注<input className="input" aria-label="作品关联备注" value={note} maxLength={2000} onChange={e => setNote(e.target.value)} placeholder="例如：改编自原作第 1 至 3 卷" /></label>{error && <p className="msg msg-error" role="alert">{error}</p>}</div>
      <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setOpen(false)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || !target} onClick={() => target && void run('add_relation', { targetId: target.id, kind, note })}>保存作品关联</button></div>
    </DraftModal>
    <GlassModal open={!!removing} title="移除作品关联" onClose={() => setRemoving(null)} dismissible={!busy}><p>移除与《{removing?.title}》的关联？两部作品的资料与进度都会保留。</p>{error && <p className="msg msg-error" role="alert">{error}</p>}<div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setRemoving(null)} data-modal-cancel>取消</button><button className="btn danger" disabled={busy} onClick={() => removing && void run('delete_relation', { relationId: removing.id })}>确认移除关联</button></div></GlassModal>
  </section>;
}
