import { useEffect, useMemo, useRef, useState } from 'react';
import { createLatestRequest } from '../lib/latestRequest';
import { open } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import PageHeader, { Icon } from '../components/PageHeader';
import WorkForm from '../components/WorkForm';
import type { WorkFormPrefill } from '../components/WorkForm';
import { downloadCover, fetchBangumiSubject, searchBangumi, searchVndb } from '../lib/api';
import type { ApiRequestConfig } from '../lib/api';
import { useSettings } from '../lib/settings';
import { CATEGORIES, CATEGORY_LABELS, SEASONS, SEASON_LABELS, STATUSES, STATUS_LABELS } from '../lib/constants';
import { getLibraryInfo, importRecords, listWorks } from '../lib/db';
import type { LibraryInfo } from '../lib/db';
import { buildBangumiPrefill, buildVndbPrefill } from '../lib/prefills';
import { normalizeTitle, parseAniListJson, parseBangumiCsv, parseKitsuCsv, parseMalXml } from '../lib/importers';
import type { ApiCategory, BangumiItem, Category, ImportRow, Season, Status, VndbItem, Work } from '../types';

type Tab = 'file' | 'api';
type FileKind = 'mal' | 'bangumi' | 'anilist' | 'kitsu';
type ApiSource = 'bangumi' | 'vndb';

const API_CATEGORIES: Array<{ key: ApiCategory; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'anime', label: '番剧' },
  { key: 'manga', label: '漫画' },
  { key: 'light_novel', label: '轻小说' },
  { key: 'galgame', label: 'Galgame' },
];

const FILE_KINDS: Array<{ key: FileKind; label: string; filters: Array<{ name: string; extensions: string[] }> }> = [
  { key: 'mal', label: 'MAL XML 文件', filters: [{ name: 'MAL 导出 XML', extensions: ['xml'] }] },
  { key: 'bangumi', label: 'Bangumi CSV 文件', filters: [{ name: 'Bangumi CSV', extensions: ['csv', 'txt'] }] },
  { key: 'anilist', label: 'AniList JSON 文件', filters: [{ name: 'AniList JSON', extensions: ['json', 'txt'] }] },
  { key: 'kitsu', label: 'Kitsu CSV 文件', filters: [{ name: 'Kitsu CSV', extensions: ['csv', 'txt'] }] },
];

function bangumiTypes(cat: ApiCategory): number[] {
  switch (cat) {
    case 'anime':
      return [2];
    case 'manga':
    case 'light_novel':
      return [1];
    case 'galgame':
      return [4];
    default:
      return [];
  }
}

function makeConflictCheck(existing: Work[]) {
  const titleSet = new Set(existing.map((w) => `${w.category}|${normalizeTitle(w.title)}|${w.year ?? ''}`));
  const idSets = {
    bangumi: new Set(existing.filter((w) => w.bangumi_id != null).map((w) => w.bangumi_id as number)),
    vndb: new Set(existing.filter((w) => w.vndb_id).map((w) => w.vndb_id as string)),
    mal: new Set(existing.filter((w) => w.mal_id != null).map((w) => `${w.category === 'anime' ? 'anime' : 'manga'}:${w.mal_id}`)),
    anilist: new Set(existing.filter((w) => w.anilist_id != null).map((w) => w.anilist_id as number)),
  };
  return (r: ImportRow): boolean => {
    if (titleSet.has(`${r.category}|${normalizeTitle(r.title)}|${r.year ?? ''}`)) return true;
    if (r.bangumi_id != null && idSets.bangumi.has(r.bangumi_id)) return true;
    if (r.vndb_id && idSets.vndb.has(r.vndb_id)) return true;
    if (r.mal_id != null && idSets.mal.has(`${r.category === 'anime' ? 'anime' : 'manga'}:${r.mal_id}`)) return true;
    if (r.anilist_id != null && idSets.anilist.has(r.anilist_id)) return true;
    return false;
  };
}

export default function ImportPage() {
  const [tab, setTab] = useState<Tab>('file');
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [fileKind, setFileKind] = useState<FileKind | null>(null);
  const [fileLibrary, setFileLibrary] = useState<LibraryInfo | null>(null);
  const [anilistScoreScale, setAnilistScoreScale] = useState(10);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const [apiSource, setApiSource] = useState<ApiSource>('bangumi');
  const [apiCategory, setApiCategory] = useState<ApiCategory>('all');
  const [keyword, setKeyword] = useState('');
  const [apiResults, setApiResults] = useState<BangumiItem[] | VndbItem[] | null>(null);
  const [apiLoading, setApiLoading] = useState(false);
  const [apiError, setApiError] = useState('');
  const [prefill, setPrefill] = useState<WorkFormPrefill | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const { settings } = useSettings();
  const searchRequest = useRef(createLatestRequest());
  const addRequest = useRef(createLatestRequest());
  useEffect(() => () => { searchRequest.current.invalidate(); addRequest.current.invalidate(); }, []);
  useEffect(() => {
    searchRequest.current.invalidate(); addRequest.current.invalidate();
    setApiLoading(false); setAdding(false); setApiResults(null); setApiError('');
  }, [settings.bangumiApiBase, settings.vndbApiBase, settings.proxyMode, settings.proxyUrl, settings.searchLimit]);

  const invalidateSearch = () => { searchRequest.current.invalidate(); addRequest.current.invalidate(); setAdding(false); setApiLoading(false); setApiResults(null); setApiError(''); };
  const changeSource = (source: ApiSource) => {
    invalidateSearch(); addRequest.current.invalidate(); setAdding(false);
    setApiSource(source); setApiCategory('all');
  };

  // 搜索始终全类别；展示结果按当前类别实时筛选
  const shownApiResults = useMemo(() => {
    if (!apiResults) return null;
    if (apiSource === 'bangumi' && apiCategory !== 'all') {
      const allowed = bangumiTypes(apiCategory);
      return apiResults.filter((it) => allowed.includes((it as BangumiItem).btype));
    }
    return apiResults;
  }, [apiResults, apiSource, apiCategory]);

  const pickFile = async (kind: FileKind) => {
    const file = await open({
      multiple: false,
      filters: FILE_KINDS.find((k) => k.key === kind)?.filters,
    });
    if (typeof file !== 'string') return;
    setBusy(true);
    setMessage('');
    try {
      const library = await getLibraryInfo();
      const text = await readTextFile(file);
      let parsed: ImportRow[] = [];
      if (kind === 'mal') parsed = parseMalXml(text);
      else if (kind === 'bangumi') parsed = parseBangumiCsv(text);
      else if (kind === 'anilist') parsed = parseAniListJson(text, anilistScoreScale);
      else if (kind === 'kitsu') parsed = parseKitsuCsv(text);
      if (parsed.length === 0) {
        setRows([]);
        setFileKind(null);
        setMessage('未解析到任何作品记录，请检查文件是否为有效的导出文件');
        return;
      }
      const isConflict = makeConflictCheck(await listWorks());
      setRows(parsed.map((r) => {
        const conflict = isConflict(r);
        return { ...r, conflict, selected: !conflict };
      }));
      setFileKind(kind);
      setFileLibrary(library);
      setMessage(`解析出 ${parsed.length} 条记录，重复项默认跳过（按标题+年份或来源 ID 判定）`);
    } catch (e) {
      setRows([]);
      setFileKind(null);
      setMessage(`读取或解析失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (idx: number, patch: Partial<ImportRow>) => {
    setRows((list) => list.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const toggleAll = (checked: boolean) => {
    setRows((list) => list.map((r) => ({ ...r, selected: checked })));
  };

  const doImport = async () => {
    const selected = rows.filter((r) => r.selected);
    if (selected.length === 0) return;
    setBusy(true);
    try {
      if (!fileLibrary) throw new Error('请重新选择导入文件');
      const { inserted, merged, skipped } = await importRecords({ works: selected }, fileLibrary);
      setRows([]);
      setFileKind(null);
      setMessage(`导入完成：新增 ${inserted} 条，合并 ${merged} 条，跳过重复 ${skipped} 条`);
    } catch (e) {
      setMessage(`导入失败：${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const doSearch = async () => {
    const kw = keyword.trim();
    if (!kw) return;
    addRequest.current.invalidate(); setAdding(false);
    const current = searchRequest.current.start();
    setApiLoading(true);
    setApiError('');
    setApiResults(null);
    try {
      const cfg: ApiRequestConfig = {
        limit: settings.searchLimit,
        apiBase: apiSource === 'bangumi' ? settings.bangumiApiBase : settings.vndbApiBase,
        proxyMode: settings.proxyMode,
        proxyUrl: settings.proxyUrl,
      };
      const res = apiSource === 'bangumi' ? await searchBangumi(kw, [], cfg) : await searchVndb(kw, cfg);
      if (!current()) return;
      setApiResults(res);
      if (res.length === 0) setApiError('没有找到相关结果，换个关键词试试');
      else setApiError('');
    } catch (e) {
      if (current()) setApiError(`搜索失败：${String(e)}`);
    } finally {
      if (current()) setApiLoading(false);
    }
  };

    const addFromBangumi = async (item: BangumiItem) => {
    const current = addRequest.current.start();
    setAdding(true);
    setApiError('');
    try {
      const full = await fetchBangumiSubject(item.id, {
        apiBase: settings.bangumiApiBase,
        proxyMode: settings.proxyMode,
        proxyUrl: settings.proxyUrl,
      });
      if (!current()) return;
      const result = await buildBangumiPrefill(full, {
          forceCategory: apiCategory,
          downloadCovers: settings.downloadCovers,
          download: (url) =>
            downloadCover(url, {
              proxyMode: settings.proxyMode,
              proxyUrl: settings.proxyUrl,
              dataDir: settings.dataDir,
            }),
        });
      if (!current()) return;
      setPrefill(result);
      setQuickOpen(true);
    } catch (e) {
      if (current()) setApiError(`获取条目信息失败：${String(e)}`);
    } finally {
      if (current()) setAdding(false);
    }
  };

    const addFromVndb = async (item: VndbItem) => {
    const current = addRequest.current.start();
    setAdding(true);
    setApiError('');
    try {
      const result = await buildVndbPrefill(item, {
          downloadCovers: settings.downloadCovers,
          download: (url) =>
            downloadCover(url, {
              proxyMode: settings.proxyMode,
              proxyUrl: settings.proxyUrl,
              dataDir: settings.dataDir,
            }),
        });
      if (!current()) return;
      setPrefill(result);
      setQuickOpen(true);
    } catch (e) {
      if (current()) setApiError(`获取条目信息失败：${String(e)}`);
    } finally {
      if (current()) setAdding(false);
    }
  };

  const selectedCount = rows.filter((r) => r.selected).length;
  const isBangumiResults = apiSource === 'bangumi';
  const kindLabel = fileKind === 'mal' ? 'MAL XML' : fileKind === 'bangumi' ? 'Bangumi CSV' : fileKind === 'anilist' ? 'AniList JSON' : fileKind === 'kitsu' ? 'Kitsu CSV' : '';

  return (
    <div className="page workspace-page import-page">
      <PageHeader icon="import" title="导入作品" description="带上已有的收藏记录，或搜索下一部想看的作品。" />
      <div className="tab-bar glass">
        <button type="button" className={`tab ${tab === 'file' ? 'active' : ''}`} aria-pressed={tab === 'file'} onClick={() => setTab('file')}>
          <Icon name="file" size={17} />文件导入
        </button>
        <button type="button" className={`tab ${tab === 'api' ? 'active' : ''}`} aria-pressed={tab === 'api'} onClick={() => setTab('api')}>
          <Icon name="search" size={17} />在线搜索
        </button>
      </div>

      {message && <div className="msg">{message}</div>}

      {tab === 'file' && (
        <div className="import-file">
          <div className="import-intro"><div><h2>从文件中带入收藏</h2><p>先选择来源和文件，核对预览后再导入。重复记录会验证并合并。</p></div><span className="page-counter">支持 4 种来源</span></div>
          <div className="import-source-grid">
            {FILE_KINDS.map(k => <button key={k.key} type="button" className="import-source-card glass" onClick={() => void pickFile(k.key)} disabled={busy} aria-label={`选择 ${k.label}`}>
              <span className={`source-symbol source-${k.key}`}>{k.key === 'mal' ? 'M' : k.key === 'bangumi' ? 'B' : k.key === 'anilist' ? 'A' : 'K'}</span><span className="source-card-info"><strong>{k.key === 'mal' ? 'MyAnimeList' : k.key === 'bangumi' ? 'Bangumi' : k.key === 'anilist' ? 'AniList' : 'Kitsu'}</strong><small>{k.label}</small></span><span className="source-card-arrow">{busy ? '处理中…' : '选择文件 →'}</span>
            </button>)}
          </div>
          <div className="import-options glass"><label>AniList 评分满分<select aria-label="AniList 评分满分" className="select select-sm" value={anilistScoreScale} onChange={e => setAnilistScoreScale(Number(e.target.value))}>{[10, 100, 5, 3].map(scale => <option key={scale} value={scale}>{scale} 分</option>)}</select></label><span>导入 AniList 前，请与文件中的评分制保持一致。</span></div>
          <details className="glass import-help"><summary>如何准备导出文件？</summary><div><p><strong>MyAnimeList</strong>：使用 Export 导出的 XML，支持番剧与漫画。</p><p><strong>Bangumi</strong>：使用收藏 CSV，需包含标题或名称列，来源 ID 可用于合并重复记录。</p><p><strong>AniList</strong>：支持含作品、评分与进度的 JSON；导入前选择对应评分满分。</p><p><strong>Kitsu</strong>：使用收藏 CSV，支持类型、状态、进度和评分等字段。</p></div></details>

          {rows.length > 0 && (
            <div className="glass import-preview">
              <div className="import-preview-head">
                <div><h3>核对导入记录</h3><p className="preview-summary">{kindLabel} · 共 {rows.length} 条 · 已选 {selectedCount} 条 · {rows.filter(r => r.conflict).length} 条已有记录</p></div>
                <label className="check-label">
                  <input type="checkbox" checked={selectedCount === rows.length} onChange={(e) => toggleAll(e.target.checked)} />
                  全选
                </label>
              </div>
              <div className="table-wrap import-table-scroll" tabIndex={0} aria-label="导入记录预览">
                <table>
                  <thead>
                    <tr>
                      <th></th>
                      <th>标题</th>
                      <th>类别</th>
                      <th>年份</th>
                      <th>季度</th>
                      <th>状态</th>
                      <th>评分</th>
                      <th>冲突</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={`${r.title}-${i}`} className={r.conflict ? 'row-conflict' : ''}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`选择导入${r.title}`} checked={r.selected}
                            onChange={(e) => updateRow(i, { selected: e.target.checked })}
                          />
                        </td>
                        <td className="cell-title" title={r.title}>{r.title}</td>
                        <td>
                          <select
                            className="select select-sm"
                            aria-label={`${r.title}的类别`} value={r.category}
                            onChange={(e) => updateRow(i, { category: e.target.value as Category })}
                          >
                            {CATEGORIES.map((c) => (
                              <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
                            ))}
                          </select>
                        </td>
                        <td>{r.year ?? '—'}</td>
                        <td>
                          {r.category === 'anime' ? (
                            <select
                              className="select select-sm"
                              aria-label={`${r.title}的季度`} value={r.season ?? ''}
                              onChange={(e) => updateRow(i, { season: (e.target.value || null) as Season | null })}
                            >
                              <option value="">未知</option>
                              {SEASONS.map((s) => (
                                <option key={s} value={s}>{SEASON_LABELS[s]}季</option>
                              ))}
                            </select>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td>
                          <select
                            className="select select-sm"
                            aria-label={`${r.title}的状态`} value={r.status}
                            onChange={(e) => updateRow(i, { status: e.target.value as Status })}
                          >
                            {STATUSES.map((s) => (
                              <option key={s} value={s}>{STATUS_LABELS[s]}</option>
                            ))}
                          </select>
                        </td>
                        <td>{r.my_rating ?? r.rating ?? '—'}</td>
                        <td>{r.conflict ? <span className="conflict-badge">重复</span> : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="import-preview-foot">
                <button className="btn ghost" onClick={() => { setRows([]); setFileKind(null); }} disabled={busy}>
                  清空
                </button>
                <button className="btn primary" onClick={() => void doImport()} disabled={busy || selectedCount === 0}>
                  {busy ? '导入中…' : `导入所选（${selectedCount} 条）`}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'api' && (
        <div className="import-api">
          <div className="import-intro"><div><h2>搜索作品，补全信息</h2><p>Bangumi 支持番剧、漫画与游戏，VNDB 专注 Galgame。先预览，再加入作品库。</p></div></div>
          <div className="api-search-bar glass" role="search">
            <div className="filter-group">
              <button type="button" className={`chip ${apiSource === 'bangumi' ? 'active' : ''}`} aria-pressed={apiSource === 'bangumi'} onClick={() => changeSource('bangumi')}>
                Bangumi
              </button>
              <button type="button" className={`chip ${apiSource === 'vndb' ? 'active' : ''}`} aria-pressed={apiSource === 'vndb'} onClick={() => changeSource('vndb')}>
                VNDB
              </button>
            </div>
            {apiSource === 'bangumi' && (
              <div className="filter-group">
                <span className="filter-label">类别</span>
                {API_CATEGORIES.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    className={`chip ${apiCategory === c.key ? 'active' : ''}`}
                    onClick={() => setApiCategory(c.key)}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            )}
            <div className="filter-group">
              <input
                className="input"
                placeholder="输入作品名称…"
                aria-label="搜索在线作品" value={keyword}
                onChange={(e) => { invalidateSearch(); setKeyword(e.target.value); }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doSearch(); }}
              />
              <button className="btn primary" onClick={() => void doSearch()} disabled={apiLoading}>
                {apiLoading ? '搜索中…' : '搜索'}
              </button>
            </div>
          </div>

          {!apiResults && !apiLoading && !apiError && <div className="api-welcome glass"><span className="page-symbol"><Icon name="search" size={26} /></span><h3>下一部喜欢的作品，从这里开始</h3><p>输入作品名称，获取简介、封面、评分与作品来源。</p><div><span>Bangumi</span><span>VNDB</span><span>最多 {settings.searchLimit} 条结果</span></div></div>}
          {apiError && <div className="msg msg-error">{apiError}</div>}

          {apiResults && apiResults.length > 0 && shownApiResults && shownApiResults.length === 0 && (
            <div className="msg">该类别下没有匹配结果，试试切换类别</div>
          )}

          {shownApiResults && shownApiResults.length > 0 && apiSource === 'bangumi' && apiCategory !== 'all' && (
            <div className="api-count">
              共 {apiResults?.length ?? 0} 条结果，当前显示 {shownApiResults.length} 条（{CATEGORY_LABELS[apiCategory]}）
            </div>
          )}

          {shownApiResults && shownApiResults.length > 0 && (
            <div className="api-results glass">
              {shownApiResults.map((item) => {
                const bg = item as BangumiItem;
                const vn = item as VndbItem;
                const title = isBangumiResults ? (bg.nameCn || bg.name) : vn.title;
                const yearRaw = isBangumiResults ? bg.date : vn.released;
                const year = yearRaw ? parseInt(yearRaw.slice(0, 4), 10) || '—' : '—';
                const score = isBangumiResults ? bg.score : vn.rating != null ? Math.round((vn.rating / 10) * 10) / 10 : null;
                const image = isBangumiResults ? bg.image : vn.image;
                return (
                  <div className="api-row" key={isBangumiResults ? `b-${bg.id}` : `v-${vn.id}`}>
                    {image ? <img className="api-thumb" src={image} alt="" loading="lazy" onError={(e) => { (e.target as HTMLImageElement).style.visibility = 'hidden'; }} /> : <div className="api-thumb api-thumb-empty">无图</div>}
                    <div className="api-info">
                      <div className="api-title" title={title}>{title}</div>
                      <div className="api-sub">
                        <span>{year}</span>
                        {score != null && <span className="api-score">★ {score}</span>}
                        {isBangumiResults && <span>{CATEGORY_LABELS[bg.btype === 1 ? 'manga' : bg.btype === 4 ? 'galgame' : 'anime']}</span>}
                      </div>
                    </div>
                    <button
                      className="btn ghost"
                      onClick={() => void (isBangumiResults ? addFromBangumi(bg) : addFromVndb(vn))}
                      disabled={adding}
                    >
                      {adding ? '获取封面中…' : '添加'}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <WorkForm
        open={quickOpen}
        prefill={prefill ?? undefined}
        onClose={() => setQuickOpen(false)}
        onSaved={() => {
          setQuickOpen(false);
          setMessage('已添加（若已存在同源作品则自动合并），可继续搜索并添加其他作品');
        }}
      />
    </div>
  );
}
