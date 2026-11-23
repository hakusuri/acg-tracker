import type { ReactNode } from 'react';

export type IconName = 'library' | 'calendar' | 'activity' | 'chart' | 'import' | 'search' | 'grid' | 'list' | 'arrow' | 'add' | 'edit' | 'clock' | 'check' | 'refresh' | 'file';

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, string> = {
    library: 'M4 4h5v16H4zM12 4h5v16h-5zM19 5l3 14',
    calendar: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h2m4 0h2m-8 4h2',
    activity: 'M3 12h4l3-8 4 16 3-8h4',
    chart: 'M4 3v18h17M8 16v-5m5 5V6m5 10v-8',
    import: 'M12 3v12m-4-4 4 4 4-4M4 15v6h16v-6',
    search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
    grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
    list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
    arrow: 'M19 12H5m6-6-6 6 6 6',
    add: 'M12 5v14M5 12h14',
    edit: 'm15 5 4 4M4 20l4-1L21 6l-4-4L4 15z',
    clock: 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
    check: 'm5 12 4 4L19 6',
    refresh: 'M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 2M5 16a8 8 0 0 0 13 2',
    file: 'M14 3H5v18h14V8zM14 3v5h5M8 13h8m-8 4h5',
  };
  return <svg className="ui-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

export default function PageHeader({ icon, title, description, children }: { icon: IconName; title: string; description: ReactNode; children?: ReactNode }) {
  return <div className="page-head workspace-head"><div className="workspace-heading"><span className="page-symbol"><Icon name={icon} size={24} /></span><div><h1>{title}</h1><p className="page-sub">{description}</p></div></div>{children && <div className="page-actions">{children}</div>}</div>;
}
