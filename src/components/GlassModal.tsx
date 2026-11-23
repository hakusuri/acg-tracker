import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

const modalStack: HTMLElement[] = [];
let originalOverflow = '';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
  dismissible?: boolean;
}

export default function GlassModal({ open, onClose, title, children, wide, dismissible = true }: Props) {
  const titleId = useId();
  const modalRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const dismissRef = useRef(dismissible);
  closeRef.current = onClose;
  dismissRef.current = dismissible;
  useEffect(() => {
    const modal = modalRef.current;
    if (!open || !modal) return;
    const previous = document.activeElement as HTMLElement | null;
    if (!modalStack.length) { originalOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden'; }
    modalStack.push(modal);
    const controls = () => [...modal.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])')].filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0);
    (modal.querySelector<HTMLElement>('[autofocus]') || controls()[0] || modal).focus();
    const keydown = (event: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== modal) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (dismissRef.current) closeRef.current(); }
      if (event.key === 'Tab') {
        const items = controls();
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (!items.length) { event.preventDefault(); modal.focus(); }
        else if (event.shiftKey && index <= 0) { event.preventDefault(); items[items.length - 1].focus(); }
        else if (!event.shiftKey && (index < 0 || index === items.length - 1)) { event.preventDefault(); items[0].focus(); }
      }
    };
    const focusin = (event: FocusEvent) => {
      if (modalStack[modalStack.length - 1] === modal && !modal.contains(event.target as Node)) (controls()[0] || modal).focus();
    };
    document.addEventListener('keydown', keydown, true);
    document.addEventListener('focusin', focusin);
    return () => {
      modalStack.splice(modalStack.indexOf(modal), 1);
      document.removeEventListener('keydown', keydown, true);
      document.removeEventListener('focusin', focusin);
      if (!modalStack.length) document.body.style.overflow = originalOverflow;
      if (previous?.isConnected) previous.focus();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div
      className="modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && dismissible) onClose();
      }}
    >
      <div ref={modalRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className={`modal glass ${wide ? 'modal-wide' : ''}`}>
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button className="icon-btn" onClick={onClose} disabled={!dismissible} aria-label="关闭" type="button">
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}
