import { useEffect, useState } from 'react';
import { pathExists, toAssetUrl } from '../lib/api';
import { CATEGORY_LABELS } from '../lib/constants';
import { createPathCache } from '../lib/coverCache';
import type { Category } from '../types';

interface Props {
  src: string;
  fallbackUrl?: string;
  category: Category;
  title: string;
  className?: string;
}

const pathCache = createPathCache(pathExists);
window.addEventListener('library-changed', () => pathCache.clear());
window.addEventListener('works-changed', () => pathCache.clear());

// A changed source gets fresh load/error state before its first render.
export default function CoverImage(props: Props) {
  return <Cover key={JSON.stringify([props.src, props.fallbackUrl])} {...props} />;
}

function Cover({ src, fallbackUrl, category, title, className }: Props) {
  const [localState, setLocalState] = useState<'checking' | 'exists' | 'missing'>('checking');
  const [failed, setFailed] = useState<string[]>([]);

  const isRemote = src !== '' && /^https?:\/\//i.test(src);
  const isLocal = !isRemote && src !== '';

  useEffect(() => {
    if (!isLocal) return;
    let cancelled = false;
    void pathCache.check(src)
      .then((ok) => {
        if (!cancelled) setLocalState(ok ? 'exists' : 'missing');
      })
      .catch(() => {
        if (!cancelled) setLocalState('missing');
      });
    return () => {
      cancelled = true;
    };
  }, [src, isLocal]);

  let url = '';
  if (!isLocal || localState !== 'checking') {
    const primary = isRemote ? src : isLocal && localState === 'exists' ? toAssetUrl(src) : '';
    url = [primary, fallbackUrl || ''].find(candidate => candidate && !failed.includes(candidate)) || '';
  }

  if (!url) {
    return (
      <div className={`cover-placeholder ${className ?? ''}`} aria-label={title}>
        <span>{CATEGORY_LABELS[category]}</span>
      </div>
    );
  }
  return <img key={url} className={className} src={url} alt={title} loading="lazy" decoding="async" onError={() => setFailed(values => values.includes(url) ? values : [...values, url])} />;
}
