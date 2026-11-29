import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import DraftModal from '../components/DraftModal';
import WorkSearch from '../components/WorkSearch';
import CoverImage from '../components/CoverImage';
import EmptyState from '../components/EmptyState';
import { getLibraryInfo, onWorksChanged } from '../lib/db';
import type { LibraryInfo } from '../lib/db';
import { changeSeries, getSeries, listSeries } from '../lib/tracking';
import type { SeriesGroup, SeriesMember, SeriesState } from '../lib/tracking';
import { CATEGORY_LABELS, STATUS_LABELS } from '../lib/constants';
import type { WorkCard } from '../types';

export default function SeriesPage() {
  const { id } = useParams(); const navigate = useNavigate(); const [params] = useSearchParams();
  const [info, setInfo] = useState<LibraryInfo | null>(null), [groups, setGroups] = useState<SeriesGroup[]>([]), [data, setData] = useState<SeriesState | null>(null);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [editing, setEditing] = useState<SeriesGroup | 'new' | null>(null), [name, setName] = useState(''), [description, setDescription] = useState(''), [deleteConfirm, setDeleteConfirm] = useState(false);
  const [adding, setAdding] = useState<{ seriesId: number; revision: number } | null>(null), [target, setTarget] = useState<WorkCard | null>(null), [note, setNote] = useState('');
  const [memberEdit, setMemberEdit] = useState<{ member: SeriesMember; seriesId: number; revision: number } | null>(null), [memberNote, setMemberNote] = useState(''), [removeConfirm, setRemoveConfirm] = useState(false);
  const [search, setSearch] = useState(''); const request = useRef(0);
  useEffect(() => { setEditing(null); setAdding(null); setMemberEdit(null); }, [id]);
  useEffect(() => { setEditing(null); setAdding(null); setMemberEdit(null); }, [info?.libraryId, info?.generation]);
  const load = useCallback(async (clear = true) => {
    const token = ++request.current;
    try {
      const current = await getLibraryInfo();
      const [list, selected] = await Promise.all([listSeries(current), id ? getSeries(current, Number(id)) : Promise.resolve(null)]);
      if (token !== request.current) return;
      setInfo(current); setGroups(list); setData(selected); if (clear) setError('');
    } catch (e) { if (token === request.current) setError(String(e)); }
    finally { if (token === request.current) setLoading(false); }
  }, [id]);
  useEffect(() => { setLoading(true); setData(null); void load(); const off = onWorksChanged(() => void load()); return () => { request.current++; off(); }; }, [load]);
  const run = async (op: string, args: Record<string, unknown>): Promise<number | null | false> => {
    if (!info || busy) return false; setBusy(true); setError('');
    try { const result = await changeSeries(op, info, args); await load(); return result; }
    catch (e) { setError(String(e)); await load(false); return false; } finally { setBusy(false); }
  };
  const startEdit = (g: SeriesGroup | 'new') => { setEditing(g); setName(g === 'new' ? '' : g.name); setDescription(g === 'new' ? '' : g.description); setDeleteConfirm(false); setError(''); };
  const rebase = async (mode: 'group' | 'adding' | 'member') => {
    const seriesId = mode === 'group' ? (editing && editing !== 'new' ? editing.id : null) : mode === 'adding' ? adding?.seriesId : memberEdit?.seriesId;
    if (!info || !seriesId || busy) return;
    setBusy(true);
    try {
      const current = await getSeries(info, seriesId);
      if (!current) throw Error('系列已被移除，草稿仍保留。');
      setData(current);
      if (mode === 'group') setEditing(current.group);
      if (mode === 'adding') setAdding({seriesId, revision:current.group.revision});
      if (mode === 'member' && memberEdit) {
        const member = current.members.find(m => m.id === memberEdit.member.id);
        if (!member) throw Error('成员已被移除，草稿仍保留，请先复制内容。');
        setMemberEdit({member, seriesId, revision:current.group.revision});
      }
      setError('已加载当前版本并保留输入，请核对后再次保存。');
    } catch(e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  const save = async () => {
    if (!editing) return;
    const result = await run('save_series', { name, description, ...(editing === 'new' ? { workId: Number(params.get('workId')) || undefined } : { seriesId: editing.id, expectedRevision: editing.revision }) });
    if (result !== false) { try { localStorage.removeItem(`acg:editor-draft:v1:${info?.libraryId}:series:${editing==='new'?'new':editing.id}`); } catch {} setEditing(null); if (typeof result === 'number') navigate(`/series/${result}`); }
  };
  const mutations = (extra: Record<string, unknown>) => ({ seriesId: data!.group.id, expectedRevision: data!.group.revision, ...extra });
  if (loading) return <div className="loading">正在加载系列…</div>;
  return <div className="page workspace-page series-page">
    <PageHeader icon="library" title={data?.group.name ?? '系列与观看顺序'} description={data ? `${data.members.length} 部作品 · 顺序可按个人偏好调整` : '将原作、动画、续作和外传整理为有顺序的系列。'}><button className="btn primary" onClick={() => startEdit('new')}>创建系列</button>{data && <button className="btn ghost" onClick={() => startEdit(data.group)}>编辑系列</button>}</PageHeader>
    {error && !editing && adding === null && !memberEdit && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void load()}>重新加载</button></div>}
    {id && <Link className="btn ghost btn-sm" to="/series">← 返回系列列表</Link>}
    {data ? <>
      {data.group.description && <p className="series-description glass">{data.group.description}</p>}
      <div className="series-order-heading"><h2>观看／阅读／游玩顺序</h2><button className="btn primary btn-sm" disabled={busy} onClick={() => { setAdding({ seriesId: data.group.id, revision: data.group.revision }); setTarget(null); setNote(''); setError(''); }}>添加系列作品</button></div>
      <p className="dim">使用上下按钮调整顺序，作品关联中的前后作方向单独保留；从系列移出作品不会删除作品记录。</p>
      <div className="series-order">{data.members.map((m, index) => <div className="series-member glass" key={m.id} data-series-work-id={m.id}>
        <strong className="series-step">{index + 1}</strong><div className="series-cover"><CoverImage src={m.cover_path} fallbackUrl={m.cover_url} title={m.title} category={m.category} className="cover-img" /></div>
        <div className="series-member-main"><Link to={`/work/${m.id}`} className="relation-title">{m.title}</Link><small className="dim">{CATEGORY_LABELS[m.category]} · {STATUS_LABELS[m.status]}</small>{m.note && <p>{m.note}</p>}</div>
        <div className="tracking-row-actions"><button className="icon-btn" aria-label={`上移系列作品 ${m.title}`} disabled={busy || index === 0} onClick={() => void run('move_series_member', mutations({ workId: m.id, direction: -1 }))}>↑</button><button className="icon-btn" aria-label={`下移系列作品 ${m.title}`} disabled={busy || index === data.members.length - 1} onClick={() => void run('move_series_member', mutations({ workId: m.id, direction: 1 }))}>↓</button><button className="btn ghost btn-sm" disabled={busy} onClick={() => { setMemberEdit({ member: m, seriesId: data.group.id, revision: data.group.revision }); setMemberNote(m.note); setRemoveConfirm(false); setError(''); }}>备注／移出</button></div>
      </div>)}</div>
      {!data.members.length && <EmptyState title="系列还没有作品" desc="从资料库选择作品，建立你的观看或阅读顺序。" />}
    </> : !id && <>
      <div className="series-search"><input className="input" aria-label="搜索系列" placeholder="搜索系列名称或说明" value={search} onChange={e => setSearch(e.target.value)} />{params.get('workId') && <p className="dim">创建系列会同时加入当前作品；加入已有系列时，请打开系列并选择「添加系列作品」。</p>}</div>
      <div className="series-grid">{groups.filter(g => `${g.name} ${g.description}`.toLowerCase().includes(search.trim().toLowerCase())).map(g => <Link className="series-card glass" to={`/series/${g.id}`} key={g.id}><h2>{g.name}</h2><p className="dim">{g.count ?? 0} 部作品</p>{g.description && <p>{g.description}</p>}<span>查看观看顺序 →</span></Link>)}</div>
      {!groups.length && <EmptyState title="还没有系列" desc="创建一个系列，把原作、续作、外传和改编作品连接起来。" />}
    </>}
    <DraftModal draftKey={`${info?.libraryId}:series:${editing==='new'?'new':editing?.id}`} values={{name,description}} restore={v => { if(typeof v.name==='string')setName(v.name);if(typeof v.description==='string')setDescription(v.description); }} open={!!editing} title={editing === 'new' ? '创建系列' : '编辑系列'} onClose={() => setEditing(null)} dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form"><label className="tracking-field">系列名称<input className="input" aria-label="系列名称" value={name} maxLength={100} onChange={e => setName(e.target.value)} /></label><label className="tracking-field">系列说明<textarea className="input" aria-label="系列说明" rows={4} value={description} maxLength={5000} onChange={e => setDescription(e.target.value)} placeholder="例如：推荐先看第一季，再看剧场版，最后看第二季" /></label>{deleteConfirm && <p>确定删除这个空系列？作品资料会保留。</p>}{error && <p className="msg msg-error" role="alert">{error}</p>}{error && editing!=='new' && <button className="btn ghost btn-sm" onClick={() => void rebase('group')} disabled={busy}>重新加载并保留输入</button>}</div>
      <div className="modal-foot">{editing && editing !== 'new' && <button className="btn danger" disabled={busy || !!data?.members.length} onClick={() => { if (!deleteConfirm) setDeleteConfirm(true); else void (async () => { if (await run('delete_series', { seriesId: editing.id, expectedRevision: editing.revision }) !== false) { setEditing(null); navigate('/series'); } })(); }}>{deleteConfirm ? '确认删除空系列' : '删除空系列'}</button>}<button className="btn ghost" disabled={busy} onClick={() => setEditing(null)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || !name.trim()} onClick={() => void save()}>保存系列</button></div>
    </DraftModal>
    <DraftModal draftKey={`${info?.libraryId}:addMember:${adding?.seriesId}`} values={{target,note}} restore={v => { if(v.target&&typeof v.target==='object'&&typeof (v.target as WorkCard).id==='number')setTarget(v.target as WorkCard);if(typeof v.note==='string')setNote(v.note); }} open={adding !== null} title="添加系列作品" onClose={() => setAdding(null)} wide dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form">{target ? <div className="tracking-selected"><strong>{target.title}</strong><button className="btn ghost btn-sm" onClick={() => setTarget(null)}>重新选择</button></div> : info && <WorkSearch libraryId={info.libraryId} generation={info.generation} exclude={data?.members.map(m => m.id) ?? []} onChoose={setTarget} />}<label className="tracking-field">顺序备注<input className="input" aria-label="系列成员备注" maxLength={2000} value={note} onChange={e => setNote(e.target.value)} placeholder="例如：第一季之后观看，含原作第 4 卷内容" /></label>{error && <><p className="msg msg-error" role="alert">{error}</p><button className="btn ghost btn-sm" disabled={busy} onClick={() => void rebase('adding')}>重新加载并保留输入</button></>}</div><div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => setAdding(null)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy || !target || !data} onClick={() => void (async () => { if (target && adding && await run('add_series_member', { seriesId: adding.seriesId, expectedRevision: adding.revision, workId: target.id, note }) !== false) {try{localStorage.removeItem(`acg:editor-draft:v1:${info?.libraryId}:addMember:${adding.seriesId}`);}catch{}setAdding(null);} })()}>加入观看顺序</button></div>
    </DraftModal>
    <DraftModal draftKey={`${info?.libraryId}:member:${memberEdit?.seriesId}:${memberEdit?.member.id}`} values={{memberNote}} restore={v => { if(typeof v.memberNote==='string')setMemberNote(v.memberNote); }} open={!!memberEdit} title="系列成员备注" onClose={() => setMemberEdit(null)} dismissible={!busy}>
      <div className="tracking-dialog-content tracking-form"><p>{memberEdit?.member.title}</p><label className="tracking-field">备注<textarea className="input" aria-label="编辑系列成员备注" rows={4} value={memberNote} maxLength={2000} onChange={e => setMemberNote(e.target.value)} /></label>{removeConfirm && <p>仅从当前系列移出，作品和进度保留。</p>}{error && <p className="msg msg-error" role="alert">{error}</p>}{error && <button className="btn ghost btn-sm" onClick={() => void rebase('member')} disabled={busy}>重新加载并保留输入</button>}</div><div className="modal-foot"><button className="btn danger" disabled={busy} onClick={() => { if (!removeConfirm) setRemoveConfirm(true); else void (async () => { if (memberEdit && await run('remove_series_member', { seriesId: memberEdit.seriesId, workId: memberEdit.member.id, expectedRevision: memberEdit.revision }) !== false) setMemberEdit(null); })(); }}>{removeConfirm ? '确认移出系列' : '从系列移出'}</button><button className="btn ghost" disabled={busy} onClick={() => setMemberEdit(null)} data-modal-cancel>取消</button><button className="btn primary" disabled={busy} onClick={() => void (async () => { if (memberEdit && await run('update_series_member', { seriesId: memberEdit.seriesId, workId: memberEdit.member.id, expectedRevision: memberEdit.revision, note: memberNote }) !== false) { try { localStorage.removeItem(`acg:editor-draft:v1:${info?.libraryId}:member:${memberEdit.seriesId}:${memberEdit.member.id}`); } catch {} setMemberEdit(null); } })()}>保存成员备注</button></div>
    </DraftModal>
  </div>;
}
