import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

/**
 * A button that opens a short list under it, right-aligned: the game's ⋯ menu and the lobby's
 * account menu (docs/product/ui-ux-flows.md). Tap or keyboard, never hover; a second tap, Escape,
 * a tap outside or tabbing out of it closes it. `children` gets `close` so an item can shut the
 * list as it acts. Pass `buttonRef` to put focus back on the toggle later (after a popup it
 * opened closes).
 */
export function Menu({
  label,
  toggle,
  toggleClassName,
  buttonRef,
  children,
}: {
  label: string;
  toggle: ReactNode;
  toggleClassName?: string;
  buttonRef?: RefObject<HTMLButtonElement>;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ownRef = useRef<HTMLButtonElement>(null);
  const button = buttonRef ?? ownRef;
  const list = useRef<HTMLDivElement>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!button.current?.contains(target) && !list.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open, button]);

  return (
    <span
      className="menu"
      onBlur={(e) => {
        // Keyboard focus moved elsewhere (Tab). A null relatedTarget is a tap on something that
        // takes no focus (Safari does not focus tapped buttons); pointerdown handles taps outside.
        const next = e.relatedTarget as Node | null;
        if (open && next && !e.currentTarget.contains(next)) setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        className={toggleClassName ? `ghost menu-toggle ${toggleClassName}` : 'ghost menu-toggle'}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        {toggle}
      </button>
      {open && (
        <div ref={list} id={id} className="menu-list">
          {children(() => setOpen(false))}
        </div>
      )}
    </span>
  );
}
