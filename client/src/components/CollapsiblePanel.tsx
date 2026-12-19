import { useId, useState, type ReactNode } from 'react';

const keyFor = (id: string) => `wizard:panelCollapsed:${id}`;

function readCollapsed(id: string): boolean {
  try {
    return localStorage.getItem(keyFor(id)) === '1';
  } catch {
    return false;
  }
}

function rememberCollapsed(id: string, collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(keyFor(id), '1');
    else localStorage.removeItem(keyFor(id));
  } catch {
    // Storage blocked (private mode): the panel just opens expanded next time.
  }
}

/**
 * A panel whose heading is a button that shows or hides its body (docs/product/ui-ux-flows.md,
 * "Profile — Stats and history"). Starts expanded; the choice is kept per device in localStorage
 * under `storageId`, like the theme. The heading keeps the panel's illuminated first letter.
 * `keepOpen` holds the body open and the toggle inert, e.g. while a one-time secret is on screen
 * that must not be hidden before it is saved.
 */
export function CollapsiblePanel({
  storageId,
  title,
  extra,
  keepOpen = false,
  children,
}: {
  storageId: string;
  title: string;
  /** Shown after the title inside the heading, e.g. a count. */
  extra?: ReactNode;
  keepOpen?: boolean;
  children: ReactNode;
}) {
  const [savedCollapsed, setCollapsed] = useState(() => readCollapsed(storageId));
  const collapsed = savedCollapsed && !keepOpen;
  const bodyId = useId();
  const toggle = () => {
    if (keepOpen) return;
    rememberCollapsed(storageId, !collapsed);
    setCollapsed(!collapsed);
  };
  return (
    <section className={collapsed ? 'panel collapsible collapsed' : 'panel collapsible'}>
      <h2>
        <button
          type="button"
          className="panel-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          aria-disabled={keepOpen || undefined}
          onClick={toggle}
        >
          {title}
          {extra && <> {extra}</>}
          {!keepOpen && <span className="panel-chevron" aria-hidden="true" />}
        </button>
      </h2>
      <div id={bodyId} className="panel-body" hidden={collapsed}>
        {children}
      </div>
    </section>
  );
}
