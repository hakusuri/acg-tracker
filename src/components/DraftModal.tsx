import { useEffect, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import GlassModal from './GlassModal';

type Values = Record<string, unknown>;
type Props = ComponentProps<typeof GlassModal> & { draftKey: string; values: Values; restore: (values: Values) => void };
export default function DraftModal({ draftKey, values, restore, onClose, children, ...props }: Props) {
  const baseline = useRef(''), session = useRef(''), latest = useRef(values), written = useRef(false);
  latest.current = values;
  const [recovery, setRecovery] = useState<Values | null>(null), [confirm, setConfirm] = useState(false), [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirm || error) panel.current?.scrollIntoView({ block: 'nearest' });
  }, [confirm, error]);
  const key = `acg:editor-draft:v1:${draftKey}`;
  useEffect(() => {
    if (!props.open) { session.current = ''; setConfirm(false); return; }
    if (session.current === key) return;
    session.current = key; baseline.current = JSON.stringify(latest.current); written.current = false;
    setConfirm(false); setError(''); setRecovery(null); setBlocked(false);
    try { const raw = localStorage.getItem(key); if (raw) { const saved = JSON.parse(raw); if (saved.version !== 1 || !saved.values || typeof saved.values !== 'object' || Array.isArray(saved.values)) throw Error('草稿格式无效，原内容已保留'); setRecovery(saved.values); } }
    catch (e) { setBlocked(true); setError(`无法读取旧草稿：${String(e)}。旧内容保留；可继续保存记录，或删除旧草稿后再暂存。`); }
  }, [props.open, key]);
  useEffect(() => {
    if (!props.open || session.current !== key || recovery || blocked) return;
    try {
      if (JSON.stringify(values) === baseline.current) {
        if (written.current) { localStorage.removeItem(key); written.current = false; }
        return;
      }
      localStorage.setItem(key, JSON.stringify({ version: 1, values, updatedAt: new Date().toISOString() }));
      written.current = true; setError('');
    } catch (e) { setError(`草稿保存失败：${String(e)}，请先保存内容或复制后关闭。`); }
  }, [values, props.open, key, recovery, blocked]);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => { if (props.open && JSON.stringify(latest.current) !== baseline.current) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', guard); return () => window.removeEventListener('beforeunload', guard);
  }, [props.open]);
  const discard = () => { try { localStorage.removeItem(key); written.current = false; setRecovery(null); setBlocked(false); setError(''); return true; } catch (e) { setError(String(e)); return false; } };
  const close = () => { if (JSON.stringify(values) !== baseline.current) { setConfirm(true); panel.current?.scrollIntoView({ block: 'nearest' }); } else onClose(); };
  // Submit buttons explicitly mark success by emitting the parent close transition; keep the
  // draft until then, including on route changes. A stale draft is offered for manual review.
  return <GlassModal {...props} onClose={close} onCancelRequest={close}>
    {(recovery || error || confirm) && <div className="draft-panel" role="status" ref={panel}>
      {error && <p className="msg-error">{error}</p>}
      {blocked && <button className="btn ghost btn-sm" disabled={props.dismissible === false} onClick={discard}>删除无法读取的草稿</button>}
      {recovery && <><p>发现未保存的草稿。恢复后请核对当前记录，再保存；不会自动覆盖数据库。</p><div className="draft-actions"><button className="btn ghost btn-sm" onClick={() => { restore(recovery); setRecovery(null); }}>恢复编辑草稿</button><button className="btn ghost btn-sm" onClick={discard}>删除此草稿</button></div></>}
      {confirm && <><p>存在未保存的修改。</p><div className="draft-actions"><button className="btn ghost btn-sm" onClick={() => setConfirm(false)}>继续编辑</button><button className="btn ghost btn-sm" disabled={blocked || props.dismissible === false} onClick={() => { try { localStorage.setItem(key, JSON.stringify({version:1,values,updatedAt:new Date().toISOString()})); onClose(); } catch(e) {setError(String(e));} }}>保留草稿并关闭</button><button className="btn danger btn-sm" disabled={props.dismissible === false} onClick={() => { if (discard()) onClose(); }}>放弃修改并关闭</button></div></>}
    </div>}
    {children}
  </GlassModal>;
}
