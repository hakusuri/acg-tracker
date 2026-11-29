import { useEffect, useLayoutEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { HashRouter, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import WorkForm from './components/WorkForm';
import BackupNotice from './components/BackupNotice';
import { startBackup, openLibrary, toAssetUrl } from './lib/api';
import { autoTimerTick } from './lib/autoTimer';
import { onRequestAddWork } from './lib/events';
import { SettingsProvider, useSettings } from './lib/settings';
import CalendarPage from './pages/CalendarPage';
import DetailPage from './pages/DetailPage';
import HomePage from './pages/HomePage';
import ImportPage from './pages/ImportPage';
import SettingsPage from './pages/SettingsPage';
import StatsPage from './pages/StatsPage';
import TimelinePage from './pages/TimelinePage';
import HealthPage from './pages/HealthPage';
import SeriesPage from './pages/SeriesPage';
import './organize.css';
import './tracking.css';

function TopBar() {
  const navigate = useNavigate();
  const [addOpen, setAddOpen] = useState(false);

  useEffect(() => onRequestAddWork(() => setAddOpen(true)), []);

  const handleSaved = (id: number) => {
    setAddOpen(false);
    navigate(`/work/${id}`);
  };

  return (
    <>
      <header className="topbar glass">
        <button type="button" className="brand" onClick={() => navigate('/')} aria-label="ACG 记录首页">
          <span className="brand-logo">◆</span>
          <span className="brand-name">ACG 记录</span>
        </button>
        <nav className="nav-links" aria-label="主导航">
          <NavLink to="/" end className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            首页
          </NavLink>
          <NavLink to="/calendar" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            日历
          </NavLink>
          <NavLink to="/series" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>系列</NavLink>
          <NavLink to="/activity" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            动态
          </NavLink>
          <NavLink to="/stats" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            统计
          </NavLink>
          <NavLink to="/import" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            导入
          </NavLink>
          <NavLink to="/settings" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
            设置
          </NavLink>
        </nav>
      </header>
      <WorkForm open={addOpen} onClose={() => setAddOpen(false)} onSaved={handleSaved} />
    </>
  );
}

function AppInner() {
  const { pathname } = useLocation();
  useLayoutEffect(() => { if (pathname !== '/') window.scrollTo(0, 0); }, [pathname]);
  const { settings, loaded, error, reload } = useSettings();
  const appReady = loaded;
  const [libraryVersion, setLibraryVersion] = useState(0);

  useEffect(() => {
    const changed = () => setLibraryVersion((value) => value + 1);
    window.addEventListener('library-changed', changed);
    return () => window.removeEventListener('library-changed', changed);
  }, []);

  useEffect(() => {
    if (!loaded || !settings.autoBackup || settings.backupCount <= 0) return;
    const timer = window.setTimeout(() => void startBackup(settings.backupCount, settings.backupMode).catch(e => console.error('自动备份失败', e)), 2000);
    return () => window.clearTimeout(timer);
  }, [loaded, settings.autoBackup, settings.backupCount, settings.backupMode, settings.dataDir, libraryVersion]);

  // Galgame 自动计时：每 5 秒检测一次配置了路径的游戏是否在运行
  useEffect(() => {
    if (!appReady) return;
    void autoTimerTick();
    const iv = window.setInterval(() => void autoTimerTick(), 5000);
    return () => window.clearInterval(iv);
  }, [appReady]);

  if (error) {
    return <div className="page"><h1>资料库暂时无法打开</h1><p className="msg msg-error">{error}</p>
      <button className="btn ghost" onClick={() => void reload().catch(() => undefined)}>重试</button>
      <button className="btn primary" onClick={() => void (async () => {
        const directory = await open({ directory: true, multiple: false });
        if (typeof directory === 'string') { await openLibrary(directory); await reload(); }
      })().catch((e) => window.alert(String(e)))}>选择已有资料库</button></div>;
  }
  if (!appReady) {
    return <div className="loading">正在加载设置…</div>;
  }

  return (
    <div className="app-shell">
      <div className={`bg ${settings.backgroundImage ? 'has-bg' : ''}`} aria-hidden="true">
        {settings.backgroundImage && (
          <img
            className="bg-image"
            src={/^https?:\/\//i.test(settings.backgroundImage) ? settings.backgroundImage : toAssetUrl(settings.backgroundImage)}
            alt=""
          />
        )}
        <div className="blob blob-1" />
        <div className="blob blob-2" />
        <div className="blob blob-3" />
      </div>
      <TopBar key={`top-${libraryVersion}`} />
      <BackupNotice />
      <main className="main" key={`pages-${libraryVersion}`}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/work/:id" element={<DetailPage />} />
          <Route path="/calendar" element={<CalendarPage />} />
          <Route path="/activity" element={<TimelinePage />} />
          <Route path="/stats" element={<StatsPage />} />
          <Route path="/import" element={<ImportPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/health" element={<HealthPage />} />
          <Route path="/series" element={<SeriesPage />} />
          <Route path="/series/:id" element={<SeriesPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  );
}

export default function App() {
  return (
    <SettingsProvider>
      <HashRouter>
        <AppInner />
      </HashRouter>
    </SettingsProvider>
  );
}
