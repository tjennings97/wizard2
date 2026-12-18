import { useEffect, useId, useRef, type ReactNode } from 'react';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A closable popup: title with a × button, scrolling body, Close button at the foot. Escape or a
 * tap outside also closes it. Focus moves to × on open and Tab stays inside the popup (the board
 * behind it must not be playable unseen); the opener returns focus on close.
 * Sits above the game's own dialogs (round summary, continue-or-end). Used by Rules and by the
 * game's Watching list, so the two open and close the same way.
 */
export function Dialog({
  title,
  onClose,
  className,
  children,
}: {
  title: string;
  onClose(): void;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  const closeBtn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // A tap outside closes only if it also started outside: a text selection dragged out of the
  // panel ends with a click on the backdrop, which must not close it.
  const pressedBackdrop = useRef(false);

  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !panel.current) return;
      const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const inside = panel.current.contains(active);
      if (e.shiftKey ? !inside || active === first : !inside || active === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="overlay popup-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) onClose();
        pressedBackdrop.current = false;
      }}
    >
      <div ref={panel} className={className ? `modal popup ${className}` : 'modal popup'}>
        <div className="popup-head">
          <h2 id={`${id}-title`}>{title}</h2>
          <button ref={closeBtn} type="button" className="ghost popup-close" onClick={onClose} aria-label={`Close ${title.toLowerCase()}`}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        {children}
        <div className="modal-foot">
          <span />
          <button type="button" className="primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
