import { useCallback, useEffect, useMemo, useState } from 'react';
import PageHeader, { Icon } from '../components/PageHeader';
import type { IconName } from '../components/PageHeader';
import EmptyState from '../components/EmptyState';
import { listActivity, onWorksChanged } from '../lib/db';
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

  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try { setEntries(await listActivity(500)); setError(''); }
    catch (e) { setError(`动态加载失败：${String(e)}`); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); return onWorksChanged(() => void refresh()); }, [refresh]);

  const actions = useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) set.add(e.action);
    return Array.from(set);
  }, [entries]);

  const shown = useMemo(
    () => (filter === 'all' ? entries : entries.filter((e) => e.action === filter)),
    [entries, filter],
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
      <PageHeader icon="activity" title="记录动态" description="从加入作品到看完最后一集，记录每一次进展。"><span className="page-counter">最近 {entries.length} 条记录</span></PageHeader>

      {error && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void refresh()}>重试</button></div>}
      {actions.length > 0 && (
        <div className="filter-bar glass activity-filters">
          <div className="filter-group">
            <button type="button" className={`chip ${filter === 'all' ? 'active' : ''}`} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              全部<span className="filter-count">{entries.length}</span>
            </button>
            {actions.map((a) => (
              <button key={a} type="button" className={`chip ${filter === a ? 'active' : ''}`} aria-pressed={filter === a} onClick={() => setFilter(a)}>
                <Icon name={ACTION_ICONS[a] ?? 'activity'} size={15} />{ACTION_LABELS[a] ?? a}<span className="filter-count">{entries.filter(e => e.action === a).length}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {entries.length === 0 ? (
        <EmptyState icon={<Icon name="activity" size={28} />} title={error ? '动态暂时无法显示' : '还没有任何动态'} desc="添加作品、更新进度或开始计时后，这里会显示操作记录" />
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
    </div>
  );
}