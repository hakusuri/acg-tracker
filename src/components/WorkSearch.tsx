import { useEffect, useRef, useState } from 'react';
import { storage } from '../lib/db';
import { CATEGORY_LABELS, STATUS_LABELS } from '../lib/constants';
import type { WorkCard } from '../types';

export default function WorkSearch({ libraryId, generation, exclude, onChoose }: { libraryId: string; generation: number; exclude: number[]; onChoose: (work: WorkCard) => void }) {
  const [works, setWorks] = useState<WorkCard[]>([]), [search, setSearch] = useState(''), [error, setError] = useState(''), [visible, setVisible] = useState(20);
  const request = useRef(0);
  useEffect(() => {
    const token = ++request.current;
    void storage<WorkCard[]>('list_work_cards', { expectedLibraryId: libraryId, expectedGeneration: generation }).then(rows => { if (request.current === token) setWorks(rows); }).catch(e => { if (request.current === token) setError(String(e)); });
    return () => { request.current++; };
  }, [libraryId, generation]);
  const excluded = new Set(exclude);
  const shown = works.filter(w => !excluded.has(w.id) && w.title.toLowerCase().includes(search.trim().toLowerCase()));
  return <div className="work-picker"><input className="input" aria-label="搜索要关联的作品" placeholder="搜索资料库中的作品" value={search} onChange={e => { setSearch(e.target.value); setVisible(20); }} />{error && <p className="msg msg-error" role="alert">{error}</p>}<div className="work-picker-list">{shown.slice(0, visible).map(w => <button key={w.id} className="work-picker-item" onClick={() => onChoose(w)}><strong>{w.title}</strong><small className="dim">{CATEGORY_LABELS[w.category]} · {STATUS_LABELS[w.status]}</small></button>)}</div>{shown.length > visible && <button className="btn ghost btn-sm" onClick={() => setVisible(v => v + 20)}>显示更多作品</button>}{!shown.length && <p className="dim">没有可选作品。请先在资料库添加需要关联的作品。</p>}</div>;
}
