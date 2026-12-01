import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

const MARGIN = 16;
const MAX_WIDTH = 300;
/** Below this much room under the button, the popover opens above it instead. */
const MIN_ROOM_BELOW = 180;

/**
 * An ⓘ button that opens a short explanation (docs/product/ui-ux-flows.md, Profile — Stats and
 * history). Tap or keyboard only, never hover; a second tap, Escape, tapping outside, scrolling or
 * resizing closes it. The popover is fixed-positioned and kept inside the viewport, so it works
 * from any tile on a 375px screen.
 */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({});
  const button = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const id = useId();

  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const rect = button.current.getBoundingClientRect();
    const width = Math.min(MAX_WIDTH, window.innerWidth - 2 * MARGIN);
    const centred = rect.left + rect.width / 2 - width / 2;
    const left = Math.max(MARGIN, Math.min(centred, window.innerWidth - MARGIN - width));
    const below = window.innerHeight - rect.bottom >= MIN_ROOM_BELOW;
    setStyle(
      below
        ? { left, width, top: rect.bottom + 4 }
        : { left, width, bottom: window.innerHeight - rect.top + 4 },
    );
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!button.current?.contains(target) && !popover.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={button}
        type="button"
        className="info-tip"
        aria-label={`How is ${label} calculated?`}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">i</span>
      </button>
      {open && (
        <div ref={popover} id={id} role="note" className="info-pop" style={style}>
          {children}
        </div>
      )}
    </>
  );
}
