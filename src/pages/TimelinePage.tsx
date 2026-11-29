import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import PageHeader, { Icon } from '../components/PageHeader';
import type { IconName } from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { getLibraryInfo, onWorksChanged } from '../lib/db';
import type { LibraryInfo } from '../lib/db';
import { searchActivity } from '../lib/organize';
import type { ActivityPage } from '../lib/organize';
import type { ActivityEntry } from '../types';

const ACTION_LABELS: Record<string, string> = {
  add: '添加作品',
  update: '编辑作品',
  progress: '进度更新',
  status: '状态变更',
  complete: '标记完结',
  play: '游玩计时',
  delete: '删除作品',
  import: '导入 / 合并',
  restore: '恢复作品',
  undo: '撤销修改',
  relation: '作品关联',
  series: '系列整理',
};

const ACTION_ICONS: Record<string, IconName> = { add: 'add', update: 'edit', progress: 'chart', status: 'refresh', complete: 'check', play: 'clock', delete: 'file', import: 'import' };

function dayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未知日期';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}

function timeStr(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

export default function TimelinePage() {
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState(''), [from, setFrom] = useState(''), [to, setTo] = useState('');
  const [query, setQuery] = useState({ search: '', from: '', to: '' });
  const [next, setNext] = useState<ActivityPage['next']>(null);
  const [pageBusy, setPageBusy] = useState(false);
  const request = useRef(0), info = useRef<LibraryInfo | null>(null);

  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    const token = ++request.current; setPageBusy(true); setNext(null);
    try {
      const current = await getLibraryInfo();
      const page = await searchActivity(current, { ...query, action: filter });
      if (token !== request.current) return;
      info.current = current; setEntries(page.items); setNext(page.next); setError('');
    }
    catch (e) { if (token === request.current) { setEntries([]); setError(`动态加载失败：${String(e)}`); } }
    finally { if (token === request.current) { setLoading(false); setPageBusy(false); } }
  }, [query, filter]);
  useEffect(() => { void refresh(); const off = onWorksChanged(() => void refresh()); return () => { request.current++; off(); }; }, [refresh]);
  const loadMore = async () => {
    if (!next || !info.current || pageBusy) return;
    const token = request.current; setPageBusy(true); setError('');
    try {
      const page = await searchActivity(info.current, { ...query, action: filter }, next);
      if (token !== request.current) return;
      setEntries(old => [...old, ...page.items]); setNext(page.next);
    } catch (e) { if (token === request.current) setError(`加载更多失败：${String(e)}`); }
    finally { if (token === request.current) setPageBusy(false); }
  };

  const actions = useMemo(() => {
    const set = new Set<string>(Object.keys(ACTION_LABELS));
    for (const e of entries) set.add(e.action);
    return Array.from(set);
  }, [entries]);

  const shown = useMemo(
    () => entries,
    [entries],
  );

  const groups = useMemo(() => {
    const map = new Map<string, ActivityEntry[]>();
    for (const e of shown) {
      const key = dayKey(e.created_at);
      const list = map.get(key) ?? [];
      list.push(e);
      map.set(key, list);
    }
    return Array.from(map.entries());
  }, [shown]);

  if (loading) return <div className="loading">正在加载…</div>;

  return (
    <div className="page workspace-page timeline-page">
      <PageHeader icon="activity" title="记录动态" description="搜索全部历史，回顾每一次观看、阅读和游玩。"><span className="page-counter">已显示 {entries.length} 条记录{next ? ' · 可继续加载' : ''}</span></PageHeader>

      <form className="activity-search glass" onSubmit={e => { e.preventDefault(); setQuery({ search, from, to }); }}>
        <label>作品／动态关键词<input className="input" aria-label="动态关键词" value={search} maxLength={1000} onChange={e => setSearch(e.target.value)} placeholder="搜索作品名称或记录内容" /></label>
        <label>开始日期<input className="input" type="date" aria-label="动态开始日期" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>结束日期<input className="input" type="date" aria-label="动态结束日期" value={to} onChange={e => setTo(e.target.value)} /></label>
        <button className="btn primary" type="submit" disabled={pageBusy}>搜索全部历史</button>
        <button className="btn ghost" type="button" onClick={() => { setSearch(''); setFrom(''); setTo(''); setFilter('all'); setQuery({ search: '', from: '', to: '' }); }}>重置</button>
      </form>

      {error && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void refresh()}>重试</button></div>}
      {actions.length > 0 && (
        <div className="filter-bar glass activity-filters">
          <div className="filter-group">
            <button type="button" className={`chip ${filter === 'all' ? 'active' : ''}`} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              全部
            </button>
            {actions.map((a) => (
              <button key={a} type="button" className={`chip ${filter === a ? 'active' : ''}`} aria-pressed={filter === a} onClick={() => setFilter(a)}>
                <Icon name={ACTION_ICONS[a] ?? 'activity'} size={15} />{ACTION_LABELS[a] ?? a}
              </button>
            ))}
          </div>
        </div>
      )}

      {entries.length === 0 ? (
        <EmptyState icon={<Icon name="activity" size={28} />} title={error ? '动态暂时无法显示' : pageBusy ? '正在搜索…' : '没有符合条件的动态'} desc="试试调整关键词、日期范围或记录类型" />
      ) : shown.length === 0 ? (
        <EmptyState icon={<Icon name="search" size={28} />} title="该分类下暂无动态" desc="试试切换其他分类" />
      ) : (
        <div className="timeline">
          {groups.map(([day, items]) => (
            <div className="timeline-day" key={day}>
              <div className="timeline-day-label"><span>{day}</span><small>{items.length} 条记录</small></div>
              <div className="activity-list">
                {items.map((e) => (
                  <div className="activity-item glass" data-action={e.action} key={e.id}>
                    <span className="activity-icon"><Icon name={ACTION_ICONS[e.action] ?? 'activity'} size={17} /></span>
                    <div className="activity-body">
                      <div className="activity-head">
                        <span className="activity-action">{ACTION_LABELS[e.action] ?? e.action}</span>
                        <span className="activity-time">{timeStr(e.created_at)}</span>
                      </div>
                      {e.detail && <div className="activity-detail">{e.detail}</div>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      {next && <div className="library-load-more"><span>已显示 {entries.length} 条记录</span><button className="btn ghost" disabled={pageBusy} onClick={() => void loadMore()}>{pageBusy ? '正在加载…' : '加载更早记录'}</button></div>}
    </div>
  );
}
