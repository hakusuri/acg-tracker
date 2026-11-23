import { useEffect, useMemo, useState } from 'react';
import PageHeader, { Icon } from '../components/PageHeader';
import CoverImage from '../components/CoverImage';
import WorkForm from '../components/WorkForm';
import type { WorkFormPrefill } from '../components/WorkForm';
import { downloadCover, fetchBangumiSubject } from '../lib/api';
import type { ApiRequestConfig } from '../lib/api';
import { listWorkCards, onWorksChanged } from '../lib/db';
import { buildBangumiPrefill } from '../lib/prefills';
import { useCalendar } from '../lib/useCalendar';
import { useSettings } from '../lib/settings';
import type { CalendarDay, CalendarItem, Category, WorkCard } from '../types';

const WEEK_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function weekdayLabel(d: CalendarDay): string {
  const idx = d.weekday >= 1 && d.weekday <= 7 ? d.weekday - 1 : -1;
  if (idx >= 0) return WEEK_LABELS[idx];
  return d.en || `周${d.weekday}`;
}

function formatCacheTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function btypeCategory(btype: number): Category {
  if (btype === 1) return 'manga';
  if (btype === 4) return 'galgame';
  return 'anime';
}

export default function CalendarPage() {
  const { settings } = useSettings();
  const { days, loading, refreshing, error: calendarError, fetchedAt: cacheTime, refresh } = useCalendar(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selectedDay, setSelectedDay] = useState<number | 'all'>('all');
  const [onlyMine, setOnlyMine] = useState(false);
  const [works, setWorks] = useState<WorkCard[]>([]);
  const [prefill, setPrefill] = useState<WorkFormPrefill | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const cfg = useMemo<ApiRequestConfig>(
    () => ({
      limit: settings.searchLimit,
      apiBase: settings.bangumiApiBase,
      proxyMode: settings.proxyMode,
      proxyUrl: settings.proxyUrl,
    }),
    [settings.searchLimit, settings.bangumiApiBase, settings.proxyMode, settings.proxyUrl],
  );

  useEffect(() => {
    let active = true;
    const loadWorks = () => void listWorkCards().then(w => { if (active) setWorks(w); }).catch(e => { if (active) setError(String(e)); });
    loadWorks();
    const off = onWorksChanged(loadWorks);
    return () => { active = false; off(); };
  }, []);

  const myIds = useMemo(() => new Set(works.filter((w) => w.bangumi_id != null).map((w) => w.bangumi_id as number)), [works]);

  const matchedDays = useMemo(() => {
    if (!days) return [];
    const kw = search.trim().toLowerCase();
    return days.map((d) => ({
      ...d,
      items: d.items.filter((it) => {
        if (kw && !(it.nameCn || it.name).toLowerCase().includes(kw)) return false;
        if (onlyMine && !myIds.has(it.id)) return false;
        return true;
      }),
    }));
  }, [days, search, onlyMine, myIds]);

  const shownDays = matchedDays.filter(day => selectedDay === 'all' || day.weekday === selectedDay);
  const totalItems = shownDays.reduce((sum, d) => sum + d.items.length, 0);
  const myCount = new Set(days?.flatMap(day => day.items.filter(item => myIds.has(item.id)).map(item => item.id)) ?? []).size;

  const addItem = async (item: CalendarItem) => {
    setBusy(true);
    setError('');
    try {
      const full = await fetchBangumiSubject(item.id, cfg);
      // 与 API 搜索页共用同一套预填逻辑，保证添加行为一致
      setPrefill(
        await buildBangumiPrefill(full, {
          forceCategory: 'all',
          downloadCovers: settings.downloadCovers,
          download: (url) =>
            downloadCover(url, {
              proxyMode: settings.proxyMode,
              proxyUrl: settings.proxyUrl,
              dataDir: settings.dataDir,
            }),
        }),
      );
      setQuickOpen(true);
    } catch (e) {
      setError(`获取条目信息失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const today = new Date().getDay() || 7;

  return (
    <div className="page workspace-page calendar-page">
      <PageHeader icon="calendar" title="追番日历" description={<>本周放送安排 {days && <><span className="header-dot">·</span> 当前显示 {totalItems} 部 · 本周已收藏 {myCount} 部</>}</>}>
        <button type="button" className="btn ghost" onClick={() => void refresh()} disabled={loading || refreshing}><Icon name="refresh" size={16} />{refreshing ? '刷新中…' : '刷新日历'}</button>
      </PageHeader>
      <div className="glass calendar-toolbar">
        <div className="calendar-filter-row"><label className="search-field"><Icon name="search" size={17} /><input aria-label="搜索日历" className="input input-sm" placeholder="搜索本周番剧…" value={search} onChange={e => setSearch(e.target.value)} /></label>
          <label className="check-label"><input type="checkbox" checked={onlyMine} onChange={e => setOnlyMine(e.target.checked)} />只看我的收藏</label>
          {cacheTime && <span className="toolbar-note">更新于 {formatCacheTime(cacheTime)}</span>}
        </div>
        <div className="weekday-nav" aria-label="放送日期筛选"><button type="button" className={`weekday-button ${selectedDay === 'all' ? 'active' : ''}`} aria-pressed={selectedDay === 'all'} onClick={() => setSelectedDay('all')}>整周<span>{matchedDays.reduce((sum, day) => sum + day.items.length, 0)}</span></button>
          {WEEK_LABELS.map((label, index) => <button key={label} type="button" className={`weekday-button ${selectedDay === index + 1 ? 'active' : ''}`} aria-pressed={selectedDay === index + 1} onClick={() => setSelectedDay(index + 1)}>{label}{today === index + 1 && <i aria-label="今天" />}<span>{matchedDays.find(day => day.weekday === index + 1)?.items.length ?? 0}</span></button>)}
          <button type="button" className="text-button weekday-today" onClick={() => setSelectedDay(today)}>回到今天</button>
        </div>
      </div>

      {(error || calendarError) && <div className="msg msg-error">{error || calendarError}</div>}

      {loading ? (
        <div className="loading">正在加载日历…</div>
      ) : !days || days.length === 0 ? (
        <div className="empty glass">
          <div className="empty-icon"><Icon name="calendar" size={28} /></div>
          <h3>暂无日历数据</h3>
          <p>请检查网络连接或在设置中配置代理后，点击「刷新日历」重试</p>
        </div>
      ) : totalItems === 0 ? (
        <div className="empty glass">
          <div className="empty-icon"><Icon name="search" size={28} /></div>
          <h3>没有符合条件的条目</h3>
          <p>试试调整搜索词或关闭「只看我的收藏」</p>
        </div>
      ) : (
        <div className={`calendar-grid ${selectedDay !== 'all' ? 'single-day' : ''}`}>
          {shownDays.map((d) => (
            <div key={d.weekday} className={`cal-col glass ${d.weekday === today ? 'cal-today' : ''}`}>
              <div className="cal-day-head">
                <span className="cal-day-label">{weekdayLabel(d)}</span>
                {d.weekday === today && <span className="cal-day-today">今天</span>}
                <span className="cal-day-count">{d.items.length} 部</span>
              </div>
              <div className="cal-items">
                {d.items.length === 0 ? (
                  <div className="cal-empty">暂无</div>
                ) : (
                  d.items.map((it) => {
                    const mine = myIds.has(it.id);
                    const cat = btypeCategory(it.btype);
                    return (
                      <div className="cal-item" key={it.id}>
                        <CoverImage
                          src={it.coverPath ?? ''}
                          fallbackUrl={it.image ?? undefined}
                          category={cat}
                          title={it.nameCn || it.name}
                          className="cal-thumb"
                        />
                        <div className="cal-info">
                          <div className="cal-title" title={it.nameCn || it.name}>{it.nameCn || it.name}</div>
                          <div className="cal-sub">
                            <span>{it.date ? it.date.slice(5) : ''}</span>
                            {it.eps != null && <span>{it.eps} 集</span>}
                            {it.score != null && <span>★{it.score}</span>}
                          </div>
                        </div>
                        {mine ? (
                          <span className="cal-mine"><Icon name="check" size={13} />已收藏</span>
                        ) : (
                          <button
                            type="button"
                            className="btn ghost btn-sm"
                            onClick={() => void addItem(it)}
                            disabled={busy}
                          >
                            添加
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <WorkForm
        open={quickOpen}
        prefill={prefill ?? undefined}
        onClose={() => setQuickOpen(false)}
        onSaved={() => {
          setQuickOpen(false);
          void listWorkCards().then(setWorks).catch(() => undefined);
        }}
      />
    </div>
  );
}
