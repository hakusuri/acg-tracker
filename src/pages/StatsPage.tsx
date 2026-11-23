import { useCallback, useEffect, useMemo, useState } from 'react';
import PageHeader from '../components/PageHeader';
import { BarChart, DonutChart } from '../components/Charts';
import { CATEGORIES, CATEGORY_COLORS, CATEGORY_LABELS, SEASON_LABELS, STATUSES, STATUS_COLORS, STATUS_LABELS } from '../lib/constants';
import { formatMinutes, listWorks, onWorksChanged } from '../lib/db';
import type { Work } from '../types';

const MIN_PER_EP = 24;
const MIN_PER_VOL_MANGA = 150;
const MIN_PER_VOL_LN = 240;

/** 时长估算：番剧按集×24分钟，漫画/轻小说按卷估算，Galgame 使用实测游玩时长。 */
function durationMinutes(w: Work): number {
  if (w.count_unit === 'chapter') return 0;
  if (w.category === 'anime') {
    const n = (w.status === 'completed' ? w.total_count : w.current_count) ?? w.current_count ?? 0;
    return n * MIN_PER_EP;
  }
  if (w.category === 'manga') {
    const n = (w.status === 'completed' ? w.total_count : w.current_count) ?? 0;
    return n * MIN_PER_VOL_MANGA;
  }
  if (w.category === 'light_novel') {
    const n = (w.status === 'completed' ? w.total_count : w.current_count) ?? 0;
    return n * MIN_PER_VOL_LN;
  }
  return w.playtime_minutes ?? 0;
}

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
  const [works, setWorks] = useState<Work[]>([]);
  const [loading, setLoading] = useState(true);

  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try { setWorks(await listWorks()); setError(''); }
    catch (e) { setError(`统计加载失败：${String(e)}`); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); return onWorksChanged(() => void refresh()); }, [refresh]);

  const stats = useMemo(() => {
    const byCategory = CATEGORIES.map((c) => ({
      label: CATEGORY_LABELS[c],
      value: works.filter((w) => w.category === c).length,
      color: CATEGORY_COLORS[c],
    }));
    const byStatus = STATUSES.map((s) => ({
      label: STATUS_LABELS[s],
      value: works.filter((w) => w.status === s).length,
      color: STATUS_COLORS[s],
    }));
    const yearMap = new Map<number, number>();
    for (const w of works) {
      if (w.year != null) yearMap.set(w.year, (yearMap.get(w.year) ?? 0) + 1);
    }
    const byYear = Array.from(yearMap.entries())
      .sort((a, b) => b[0] - a[0])
      .map(([label, value]) => ({ label: String(label), value, color: '#7c9cff' }));
    const seasonMap = new Map<string, number>();
    for (const w of works) {
      if (w.category === 'anime' && w.year != null && w.season) {
        const key = `${w.year} ${SEASON_LABELS[w.season]}`;
        seasonMap.set(key, (seasonMap.get(key) ?? 0) + 1);
      }
    }
    const bySeason = Array.from(seasonMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([label, value]) => ({ label, value, color: '#a78bfa' }));
    const rated = works.filter((w) => w.my_rating != null || w.rating != null);
    const avg =
      rated.length > 0
        ? rated.reduce((sum, w) => sum + (w.my_rating ?? w.rating ?? 0), 0) / rated.length
        : null;

    const durations = CATEGORIES.map((c) => ({
      label: CATEGORY_LABELS[c],
      value: works.filter((w) => w.category === c).reduce((sum, w) => sum + durationMinutes(w), 0),
      color: CATEGORY_COLORS[c],
    }));
    const totalMinutes = durations.reduce((sum, d) => sum + d.value, 0);
    return { completed: works.filter(w => w.status === 'completed').length, watching: works.filter(w => w.status === 'watching').length, byCategory, byStatus, byYear, bySeason, total: works.length, avg, durations, totalMinutes };
  }, [works]);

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
