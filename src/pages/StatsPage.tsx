import { useCallback, useEffect, useMemo, useState } from 'react';
import PageHeader from '../components/PageHeader';
import { BarChart, DonutChart } from '../components/Charts';
import { CATEGORIES, CATEGORY_COLORS, CATEGORY_LABELS, SEASON_LABELS, STATUSES, STATUS_COLORS, STATUS_LABELS } from '../lib/constants';
import { formatMinutes, getWorkStats, onWorksChanged } from '../lib/db';
import type { WorkStats } from '../types';

function formatHours(mins: number): string {
  if (mins <= 0) return '—';
  if (mins >= 1440) {
    const days = Math.floor(mins / 1440);
    const hours = Math.round((mins % 1440) / 60);
    return `${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
  }
  return `${(mins / 60).toFixed(1)} 小时`;
}

export default function StatsPage() {
  const [snapshot, setSnapshot] = useState<WorkStats | null>(null);
  const [loading, setLoading] = useState(true);

  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try { setSnapshot(await getWorkStats()); setError(''); }
    catch (e) { setError(`统计加载失败：${String(e)}`); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); return onWorksChanged(() => void refresh()); }, [refresh]);

  const stats = useMemo(() => {
    const byCategory = CATEGORIES.map(category => ({ label: CATEGORY_LABELS[category], value: snapshot?.categories.find(row => row.category === category)?.value || 0, color: CATEGORY_COLORS[category] }));
    const byStatus = STATUSES.map(status => ({ label: STATUS_LABELS[status], value: snapshot?.states.find(row => row.status === status)?.value || 0, color: STATUS_COLORS[status] }));
    const byYear = (snapshot?.years || []).map(row => ({ label: String(row.year), value: row.value, color: '#7c9cff' }));
    const bySeason = (snapshot?.seasons || []).map(row => ({ label: `${row.year} ${SEASON_LABELS[row.season] || row.season}`, value: row.value, color: '#a78bfa' })).sort((a,b) => b.label.localeCompare(a.label));
    const durations = CATEGORIES.map(category => ({ label: CATEGORY_LABELS[category], value: snapshot?.categories.find(row => row.category === category)?.minutes || 0, color: CATEGORY_COLORS[category] }));
    return { total: snapshot?.totals.total || 0, watching: snapshot?.totals.watching || 0, completed: snapshot?.totals.completed || 0, avg: snapshot?.totals.avg ?? null, byCategory, byStatus, byYear, bySeason, durations, totalMinutes: durations.reduce((sum,row) => sum+row.value,0) };
  }, [snapshot]);

  if (loading) return <div className="loading">正在加载…</div>;

  return (
    <div className="page workspace-page stats-page">
      <PageHeader icon="chart" title="记录统计" description="从作品、进度到投入的时间，回看自己的收藏轨迹。" />
      {error && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void refresh()}>重试</button></div>}
      <div className="stats-summary overview-metrics">
        <div className="stat-card glass"><div className="stat-label">作品总数</div><div className="stat-value">{stats.total}<small>部</small></div><div className="metric-note">四个类别的全部收藏</div></div>
        <div className="stat-card glass"><div className="stat-label">正在进行</div><div className="stat-value">{stats.watching}<small>部</small></div><div className="metric-note">正在观看、阅读或游玩</div></div>
        <div className="stat-card glass"><div className="stat-label">已完结</div><div className="stat-value">{stats.completed}<small>部</small></div><div className="metric-note">完成率 {stats.total ? Math.round(stats.completed / stats.total * 100) : 0}%</div></div>
        <div className="stat-card glass"><div className="stat-label">平均评分</div><div className="stat-value">{stats.avg != null ? stats.avg.toFixed(1) : '—'}<small>/ 10</small></div><div className="metric-note">优先采用个人评分</div></div>
      </div>

      <div className="stats-grid">
        <section className="glass stat-panel">
          <div className="panel-heading"><h2>类别分布</h2><span>作品数量</span></div>
          <BarChart data={stats.byCategory} />
        </section>
        <section className="glass stat-panel">
          <div className="panel-heading"><h2>状态分布</h2><span>当前记录进度</span></div>
          <DonutChart data={stats.byStatus} />
        </section>
        <section className="glass stat-panel">
          <div className="panel-heading"><h2>作品年份</h2><span>按发行年份统计</span></div>
          <div className="chart-scroll" tabIndex={0} aria-label="全部年份统计"><BarChart data={stats.byYear} /></div>
        </section>
        <section className="glass stat-panel">
          <div className="panel-heading"><h2>番剧季度</h2><span>年份与放送季度</span></div>
          <div className="chart-scroll" tabIndex={0} aria-label="全部季度统计"><BarChart data={stats.bySeason} /></div>
        </section>
        <section className="glass stat-panel stat-panel-wide">
          <div className="duration-heading"><div><h2>投入的时间</h2><p>番剧与阅读按进度估算，Galgame 按实测时间统计</p></div><strong>{formatHours(stats.totalMinutes)}</strong></div>
          <BarChart data={stats.durations} />
          <p className="stat-note">
            估算规则：番剧 24 分钟/集，漫画 150 分钟/卷，轻小说 240 分钟/卷（完结按总量、进行中按当前进度）；以话数记录的阅读进度暂不计入卷数估算；Galgame 使用实测游玩时长。
          </p>
          <div className="stats-summary mini">
            {stats.durations.map((d) => (
              <div className="stat-card glass" key={d.label}>
                <div className="stat-value" style={{ color: d.color }}>{formatHours(d.value)}</div>
                <div className="stat-label">{d.label}</div>
              </div>
            ))}
            <div className="stat-card glass">
              <div className="stat-value">{formatMinutes(stats.totalMinutes)}</div>
              <div className="stat-label">合计</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
