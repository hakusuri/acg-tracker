import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import PageHeader, { Icon } from '../components/PageHeader';
import CoverImage from '../components/CoverImage';
import EmptyState from '../components/EmptyState';
import { useCalendar } from '../lib/useCalendar';
import { CATEGORIES, CATEGORY_COLORS, CATEGORY_LABELS, progressUnit, STATUSES, SEASONS, SEASON_LABELS, STATUS_COLORS, STATUS_LABELS } from '../lib/constants';
import { incrementProgress, listWorks, onWorksChanged } from '../lib/db';
import { requestAddWork } from '../lib/events';
import { seedSampleData } from '../lib/seed';
import { useSettings } from '../lib/settings';
import type { SortKey } from '../lib/settings';
import type { Category, Season, Status, Work } from '../types';

type CategoryFilter = Category | 'all';
type SeasonFilter = Season | 'all';

function progressText(w: Work): string {
  const unit = progressUnit(w);
  const cur = w.current_count != null ? w.current_count : 0;
  return w.total_count != null ? `${cur} / ${w.total_count} ${unit}` : `${cur} ${unit}`;
}

export default function HomePage() {
  const navigate = useNavigate();
  const { settings, update } = useSettings();
  const [works, setWorks] = useState<Work[]>([]);
  const [loading, setLoading] = useState(true);
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [year, setYear] = useState<number | 'all'>('all');
  const [season, setSeason] = useState<SeasonFilter>('all');
  const [status, setStatus] = useState<Status | 'all'>('all');
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState('all');
  const [sort, setSort] = useState<SortKey>(settings.defaultSort);
  const [seedBusy, setSeedBusy] = useState(false);
  const calendar = useCalendar();
  const airingIds = useMemo(() => new Set(calendar.days?.flatMap(d => d.items.map(i => i.id)) ?? []), [calendar.days]);
  const airingLoaded = !calendar.loading;

  const refresh = useCallback(async () => {
    try {
      setWorks(await listWorks());
      setError('');
    } catch (e) {
      setError(`作品库加载失败：${String(e)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return onWorksChanged(() => void refresh());
  }, [refresh]);

  const years = useMemo(
    () => Array.from(new Set(works.map((w) => w.year).filter((y): y is number => y != null))).sort((a, b) => b - a),
    [works],
  );

  const tags = useMemo(() => {
    const set = new Set<string>();
    for (const w of works) {
      for (const t of (w.tags ?? '').split(/[,，、]/)) {
        const s = t.trim();
        if (s) set.add(s);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [works]);

  const filtered = useMemo(() => {
    const kw = search.trim().toLowerCase();
    const list = works.filter((w) => {
      if (status !== 'all' && w.status !== status) return false;
      if (category !== 'all' && w.category !== category) return false;
      if (year !== 'all' && w.year !== year) return false;
      if (season !== 'all' && (w.category !== 'anime' || w.season !== season)) return false;
      if (tagFilter !== 'all' && !(w.tags ?? '').split(/[,，、]/).map((t) => t.trim()).includes(tagFilter)) return false;
      if (kw && !w.title.toLowerCase().includes(kw)) return false;
      return true;
    });
    list.sort((a, b) => {
      switch (sort) {
        case 'created_asc':
          return a.created_at.localeCompare(b.created_at);
        case 'year_desc':
          return (b.year ?? -1) - (a.year ?? -1);
        case 'year_asc':
          return (a.year ?? -1) - (b.year ?? -1);
        case 'rating_desc':
          return (b.my_rating ?? b.rating ?? -1) - (a.my_rating ?? a.rating ?? -1);
        case 'title':
          return a.title.localeCompare(b.title, 'zh-CN');
        default:
          return b.created_at.localeCompare(a.created_at);
      }
    });
    return list;
  }, [works, category, status, year, season, tagFilter, search, sort]);

  const airingCount = useMemo(
    () =>
      works.filter(
        (w) => w.category === 'anime' && w.status === 'watching' && w.bangumi_id != null && airingIds.has(w.bangumi_id),
      ).length,
    [works, airingIds],
  );

  const showSeasonFilter = category === 'all' || category === 'anime';

  const seed = async () => {
    setSeedBusy(true);
    try {
      await seedSampleData();
    } catch (e) { setError(`示例数据载入失败：${String(e)}`); } finally {
      setSeedBusy(false);
    }
  };

  const bump = async (w: Work) => {
    const cur = w.current_count ?? 0;
    const cap = w.total_count ?? Infinity;
    const next = Math.min(cap, cur + 1);
    if (next === cur) return;
    try { await incrementProgress(w.id, w); } catch (e) { setError(`进度更新失败：${String(e)}`); }
  };

  const clearFilters = () => {
    setCategory('all');
    setStatus('all');
    setYear('all');
    setSeason('all');
    setTagFilter('all');
    setSearch('');
  };

  if (loading) return <div className="loading">正在加载…</div>;

  return (
    <div className="page workspace-page library-page">
      <PageHeader icon="library" title="我的作品库" description={<>收藏每一段喜欢的故事 <span className="header-dot">·</span> {works.length} 部作品</>}>
          <div className="view-toggle">
            <button
              type="button"
              className={`chip ${settings.viewMode === 'grid' ? 'active' : ''}`}
              onClick={() => void update({ viewMode: 'grid' }).catch(e => setError(`视图保存失败：${String(e)}`))}
              title="网格视图" aria-label="网格视图" aria-pressed={settings.viewMode === 'grid'}
            >
              <Icon name="grid" size={17} />
            </button>
            <button
              type="button"
              className={`chip ${settings.viewMode === 'list' ? 'active' : ''}`}
              onClick={() => void update({ viewMode: 'list' }).catch(e => setError(`视图保存失败：${String(e)}`))}
              title="列表视图" aria-label="列表视图" aria-pressed={settings.viewMode === 'list'}
            >
              <Icon name="list" size={17} />
            </button>
          </div>
          <button className="btn primary" onClick={requestAddWork}><Icon name="add" size={17} />添加作品</button>
      </PageHeader>
      {error && <div className="msg msg-error" role="alert">{error}<button className="btn ghost btn-sm" onClick={() => void refresh()}>重试</button></div>}

      {airingLoaded && airingCount > 0 && (
        <button type="button" className="airing-banner glass" onClick={() => navigate('/calendar')}>
          <span className="airing-dot" />
          本周有 {airingCount} 部「在看」番剧正在放送，点击查看追番日历 →
        </button>
      )}

      <div className="filter-bar glass library-filters">
        <div className="filter-group category-filters" aria-label="作品类别">
          {(['all', ...CATEGORIES] as CategoryFilter[]).map((c) => (
            <button
              key={c}
              type="button"
              className={`chip ${category === c ? 'active' : ''}`} aria-pressed={category === c}
              onClick={() => { setCategory(c); if (c !== 'all' && c !== 'anime') setSeason('all'); }}
            >
              {c === 'all' ? '全部作品' : CATEGORY_LABELS[c]}<span className="filter-count">{c === 'all' ? works.length : works.filter(w => w.category === c).length}</span>
            </button>
          ))}
        </div>
        <div className="filter-group library-filter-controls">
          <label className="search-field"><Icon name="search" size={17} /><input aria-label="搜索作品" className="input input-sm" placeholder="搜索作品标题…" value={search} onChange={e => setSearch(e.target.value)} /></label>
          <select aria-label="作品状态" className="select select-sm" value={status} onChange={e => setStatus(e.target.value as Status | 'all')}><option value="all">全部状态</option>{STATUSES.map(key => <option key={key} value={key}>{STATUS_LABELS[key]}</option>)}</select>
          <select
            className="select select-sm"
            aria-label="作品年份" value={year}
            onChange={(e) => setYear(e.target.value === 'all' ? 'all' : Number(e.target.value))}
          >
            <option value="all">全部年份</option>
            {years.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
          {showSeasonFilter && (
            <select
              className="select select-sm"
              aria-label="作品季度" value={season}
              onChange={(e) => setSeason(e.target.value as SeasonFilter)}
            >
              <option value="all">全部季度</option>
              {SEASONS.map((s) => (
                <option key={s} value={s}>{SEASON_LABELS[s]}季</option>
              ))}
            </select>
          )}
          {tags.length > 0 && (
            <select
              className="select select-sm"
              aria-label="作品标签" value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
            >
              <option value="all">全部标签</option>
              {tags.map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          )}

          <select className="select select-sm" aria-label="作品排序" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            <option value="created_desc">最新添加</option>
            <option value="created_asc">最早添加</option>
            <option value="year_desc">年份新→旧</option>
            <option value="year_asc">年份旧→新</option>
            <option value="rating_desc">评分高→低</option>
            <option value="title">标题排序</option>
          </select>
        </div>
      </div>

      <div className="collection-result"><span>显示 <strong>{filtered.length}</strong> 部作品{filtered.length !== works.length && ` / 共 ${works.length} 部`}</span>{(category !== 'all' || status !== 'all' || year !== 'all' || season !== 'all' || tagFilter !== 'all' || search) && <button type="button" className="text-button" onClick={clearFilters}>重置筛选</button>}</div>

      {works.length === 0 ? (
        <EmptyState icon={<Icon name="library" size={28} />} title={error ? '作品库暂时无法显示' : '还没有任何作品'} desc={error ? '请重试加载，或在设置中检查资料库位置。' : '点击「添加作品」录入第一部，或载入示例数据快速体验'}>
          {!error && <><button className="btn primary" onClick={requestAddWork}>添加第一部作品</button>
          <button className="btn ghost" onClick={seed} disabled={seedBusy}>
            {seedBusy ? '载入中…' : '载入示例数据'}
          </button></>}
        </EmptyState>
      ) : filtered.length === 0 ? (
        <EmptyState icon={<Icon name="search" size={28} />} title="没有符合条件的作品" desc="试试调整筛选条件或搜索关键词">
          <button className="btn ghost" onClick={clearFilters}>
            清除筛选
          </button>
        </EmptyState>
      ) : settings.viewMode === 'list' ? (
        <div className="work-list">
          {filtered.map((w) => {
            const remaining = w.status === 'watching' && w.total_count != null ? w.total_count - (w.current_count ?? 0) : 0;
            const isAiring = w.category === 'anime' && w.status === 'watching' && w.bangumi_id != null && airingIds.has(w.bangumi_id);
            return (
              <div
                key={w.id}
                className="list-card glass"
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/work/${w.id}`)}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); navigate(`/work/${w.id}`); }
                }}
              >
                <div className="list-cover">
                  <CoverImage src={w.cover_path} fallbackUrl={w.cover_url} category={w.category} title={w.title} className="cover-img" />
                </div>
                <div className="list-main">
                  <div className="list-title">{w.title}</div>
                  <div className="list-sub">
                    <span style={{ color: CATEGORY_COLORS[w.category] }}>{CATEGORY_LABELS[w.category]}</span>
                    <span>
                      {w.year ?? '未知年份'}
                      {w.category === 'anime' && w.season ? ` ${SEASON_LABELS[w.season]}` : ''}
                    </span>
                    <span style={{ color: STATUS_COLORS[w.status] }}>{STATUS_LABELS[w.status]}</span>
                    <span>{progressText(w)}</span>
                    {isAiring && <span className="badge-airing">本周更新中</span>}
                    {remaining > 0 && <span className="badge-remain">剩 {remaining}</span>}
                  </div>
                </div>
                <div className="list-side">
                  {(w.my_rating ?? w.rating) != null && (
                    <span className="work-rating">★ {w.my_rating ?? w.rating}</span>
                  )}
                  {w.status !== 'completed' && w.status !== 'dropped' && (
                    <button
                      type="button"
                      className="btn ghost btn-sm"
                      aria-label={`为《${w.title}》增加进度`} disabled={w.total_count != null && (w.current_count ?? 0) >= w.total_count}
                      onClick={(e) => {
                        e.stopPropagation();
                        void bump(w);
                      }}
                    >
                      +1 进度
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="work-grid">
          {filtered.map((w) => {
            const remaining = w.status === 'watching' && w.total_count != null ? w.total_count - (w.current_count ?? 0) : 0;
            const isAiring = w.category === 'anime' && w.status === 'watching' && w.bangumi_id != null && airingIds.has(w.bangumi_id);
            return (
              <div
                key={w.id}
                className="work-card glass"
                role="button"
                tabIndex={0}
                onClick={() => navigate(`/work/${w.id}`)}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); navigate(`/work/${w.id}`); }
                }}
              >
                <div className="work-cover">
                  <CoverImage src={w.cover_path} fallbackUrl={w.cover_url} category={w.category} title={w.title} className="cover-img" />
                  <span className="status-pill" style={{ background: STATUS_COLORS[w.status] }}>
                    {STATUS_LABELS[w.status]}
                  </span>
                  <span className="cat-badge" style={{ background: CATEGORY_COLORS[w.category] }}>
                    {CATEGORY_LABELS[w.category]}
                  </span>
                  {isAiring && <span className="badge-airing badge-abs">更新中</span>}
                  {remaining > 0 && <span className="badge-remain badge-abs">剩 {remaining}</span>}
                  {w.status !== 'completed' && w.status !== 'dropped' && (
                    <button
                      type="button"
                      className="quick-plus"
                      title="进度 +1" aria-label={`为《${w.title}》增加进度`} disabled={w.total_count != null && (w.current_count ?? 0) >= w.total_count}
                      onClick={(e) => {
                        e.stopPropagation();
                        void bump(w);
                      }}
                    >
                      +1
                    </button>
                  )}
                </div>
                <div className="work-meta">
                  <h3 className="work-title" title={w.title}>{w.title}</h3>
                  <div className="work-sub">
                    <span>
                      {w.year ?? '未知年份'}
                      {w.category === 'anime' && w.season ? ` ${SEASON_LABELS[w.season]}` : ''}
                    </span>
                    <span className="work-rating">{(w.my_rating ?? w.rating) != null ? `★${w.my_rating ?? w.rating}` : ''}</span>
                  </div>
                  <div className="work-progress"><span>{progressText(w)}</span>{w.total_count != null && w.total_count > 0 && <progress aria-label={`${w.title}的进度`} value={Math.min(w.current_count ?? 0, w.total_count)} max={w.total_count} />}</div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
