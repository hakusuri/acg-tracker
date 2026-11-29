import { Children, Fragment, cloneElement, isValidElement, useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

const modalStack: HTMLElement[] = [];
let originalOverflow = '';

function splitContent(children: ReactNode): { content: ReactNode[]; footer: ReactNode[] } {
  const content: ReactNode[] = [], footer: ReactNode[] = [];
  const collect = (nodes: ReactNode, prefix = '') => Children.toArray(nodes).forEach(child => {
    if (isValidElement<{ children?: ReactNode; className?: string }>(child)) {
      if (child.type === Fragment) { collect(child.props.children, `${prefix}${child.key}:`); return; }
      const keyed = cloneElement(child, { key: `${prefix}${child.key}` });
      if (typeof child.type === 'string' && child.props.className?.split(/\s+/).includes('modal-foot')) footer.push(keyed);
      else content.push(keyed);
      return;
    }
    content.push(child);
  });
  collect(children);
  return { content, footer };
}

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
  dismissible?: boolean;
  onCancelRequest?: () => void;
}

export default function GlassModal({ open, onClose, title, children, wide, dismissible = true, onCancelRequest }: Props) {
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
    (modal.querySelector<HTMLElement>('[autofocus]') || controls()[0] || modal).focus({ preventScroll: true });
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
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  const { content, footer } = splitContent(children);
  return createPortal(
    <div
      className="modal-overlay"
      onClickCapture={e => { const button = (e.target as HTMLElement).closest('button[data-modal-cancel]'); if (onCancelRequest && dismissible && button && !(button as HTMLButtonElement).disabled) { e.preventDefault(); e.stopPropagation(); onCancelRequest(); } }}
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
        <div className="modal-body">{content}</div>
        {footer.length > 0 && <div className="modal-footer-region">{footer}</div>}
      </div>
    </div>, document.body
  );
}
