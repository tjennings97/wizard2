import { useEffect, useState } from 'react';

/**
 * The light/dark choice. public/theme-init.js owns it: it runs before first paint, applies the
 * theme to <html data-theme>, follows the device while the choice is 'system', and keeps the choice
 * in this device's localStorage. This hook reads and changes it through window.wizardTheme.
 */
export type ThemePreference = 'system' | 'light' | 'dark';

declare global {
  interface Window {
    wizardTheme?: { get(): ThemePreference; set(pref: ThemePreference): void };
  }
}

const current = (): ThemePreference => window.wizardTheme?.get() ?? 'system';

/**
 * False if theme-init.js didn't load (a stale deploy, a network or CSP failure). There is then
 * nothing to apply or save a choice, so callers hide the control rather than show one that does
 * nothing.
 */
export const themeChoiceAvailable = (): boolean => !!window.wizardTheme;

export function useThemePreference(): [ThemePreference, (pref: ThemePreference) => void] {
  const [pref, setPref] = useState<ThemePreference>(current);
  useEffect(() => {
    // A change made in another tab.
    const sync = () => setPref(current());
    window.addEventListener('wizard:themechange', sync);
    return () => window.removeEventListener('wizard:themechange', sync);
  }, []);
  const choose = (next: ThemePreference) => {
    if (!window.wizardTheme) return;
    window.wizardTheme.set(next);
    setPref(window.wizardTheme.get());
  };
  return [pref, choose];
}
