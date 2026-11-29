/*
 * Theme preference (docs/design/ui-foundation.md, "Light variant"). Loaded as a plain, blocking
 * script in <head> so the right theme is on <html> before the first paint (no flash). The CSP allows
 * only same-origin script files, so this can't be inline.
 *
 * The preference is 'system' (the default: follow the device), 'light' or 'dark', kept in this
 * device's localStorage. The resolved theme ('light' | 'dark') goes on <html data-theme>, which
 * tokens.css keys the light palette on. The browser-chrome colour (theme-color) follows it.
 *
 * window.wizardTheme is the React side's handle (client/src/theme.ts).
 */
(function () {
  var KEY = 'wizard:theme';
  var CHROME = { dark: '#0b1a3a', light: '#ece3cc' };
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function read() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'light' || v === 'dark' ? v : 'system';
    } catch (e) {
      return 'system';
    }
  }

  var pref = read();

  function resolve(p) {
    if (p === 'light' || p === 'dark') return p;
    return media && media.matches ? 'light' : 'dark';
  }

  function apply() {
    var theme = resolve(pref);
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', CHROME[theme]);
    // Lets an open settings control follow a change made in another tab.
    window.dispatchEvent(new Event('wizard:themechange'));
  }

  function set(p) {
    pref = p === 'light' || p === 'dark' ? p : 'system';
    try {
      if (pref === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, pref);
    } catch (e) {
      // Storage blocked (private mode): the choice lasts until the page is reloaded.
    }
    apply();
  }

  // Follow the device while the preference is 'system'.
  if (media) {
    var onChange = function () {
      if (pref === 'system') apply();
    };
    if (media.addEventListener) media.addEventListener('change', onChange);
    else if (media.addListener) media.addListener(onChange);
  }

  // Another tab changed the preference.
  window.addEventListener('storage', function (e) {
    if (e.key === KEY || e.key === null) {
      pref = read();
      apply();
    }
  });

  window.wizardTheme = {
    get: function () {
      return pref;
    },
    set: set,
  };

  apply();
})();
