import { useState } from 'react';
import GlassModal from './GlassModal';
import type { WorkCard } from '../types';
import type { LibraryInfo } from '../lib/db';
import { batchUpdate } from '../lib/organize';
import { STATUS_LABELS, STATUSES, SEASONS, SEASON_LABELS } from '../lib/constants';

export default function BatchEditDialog({ works, info, onClose, onSaved }: { works: WorkCard[]; info: LibraryInfo; onClose: () => void; onSaved: () => void }) {
  const [status, setStatus] = useState(''), [tags, setTags] = useState(''), [year, setYear] = useState(''), [season, setSeason] = useState('');
  const [preview, setPreview] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const allAnime = works.every(w => w.category === 'anime');
  const patch = () => {
    const result: Record<string, unknown> = {};
    if (status) result.status = status;
    if (year) { const value = Number(year); if (!Number.isInteger(value) || value < 1 || value > 9999) throw Error('年份应为 1 至 9999 的整数'); result.year = value; }
    if (season) result.season = season;
    if (!Object.keys(result).length && !tags.trim()) throw Error('请至少指定一项修改');
    return result;
  };
  const prepare = () => { try { patch(); setError(''); setPreview(true); } catch (e) { setError(String(e)); } };
  const commit = async () => {
    setBusy(true); setError('');
    try { await batchUpdate(info, works, patch(), tags); onSaved(); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  return <GlassModal open title={`批量整理 · ${works.length} 部作品`} onClose={onClose} wide dismissible={!busy}>
    <div className="batch-content">
      {error && <p className="msg msg-error" role="alert">{error}</p>}
      {preview ? <>
        <p>确认以下修改。未填写的项目保留原值；全部作品会在一次事务中更新，可在「整理与恢复」中整体撤销。</p>
        <div className="batch-preview"><dl>
          {status && <><dt>状态</dt><dd>{STATUS_LABELS[status as keyof typeof STATUS_LABELS]}</dd></>}
          {year && <><dt>年份</dt><dd>{year}</dd></>}
          {season && <><dt>季度</dt><dd>{SEASON_LABELS[season as keyof typeof SEASON_LABELS]}季</dd></>}
          {tags.trim() && <><dt>追加标签</dt><dd>{tags}</dd></>}
        </dl></div>
        <ul className="batch-titles">{works.map(w => <li key={w.id}>{w.title}{status && ` · ${STATUS_LABELS[w.status]} → ${STATUS_LABELS[status as keyof typeof STATUS_LABELS]}`}</li>)}</ul>
      </> : <>
        <p className="dim">为所选作品统一整理资料，留空即保留原值。标签只追加，不会清除已有标签。</p>
        <div className="organize-fields">
          <label>修改状态<select className="select" value={status} onChange={e => setStatus(e.target.value)}><option value="">保留原状态</option>{STATUSES.map(s => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}</select></label>
          <label>修改年份<input className="input" type="number" min="1" max="9999" value={year} onChange={e => setYear(e.target.value)} placeholder="保留原年份" /></label>
          <label>修改季度<select className="select" disabled={!allAnime} value={season} onChange={e => setSeason(e.target.value)}><option value="">{allAnime ? '保留原季度' : '仅限全部选中番剧时修改'}</option>{SEASONS.map(s => <option key={s} value={s}>{SEASON_LABELS[s]}季</option>)}</select></label>
          <label>追加标签<input className="input" value={tags} maxLength={500} onChange={e => setTags(e.target.value)} placeholder="多个标签用逗号分隔" /></label>
        </div>
      </>}
    </div>
    <div className="modal-foot"><button className="btn ghost" disabled={busy} onClick={() => preview ? setPreview(false) : onClose()}>{preview ? '返回修改' : '取消'}</button><button className="btn primary" disabled={busy} onClick={() => preview ? void commit() : prepare()}>{busy ? '正在保存…' : preview ? '确认批量修改' : '预览修改'}</button></div>
  </GlassModal>;
}
