/*
 * Theme bootstrap. Loaded synchronously from <head> (before styles) so the
 * saved theme is applied before first paint. External file => no inline
 * script, compatible with a strict `script-src 'self'` policy.
 *
 * Keep in sync with src/theme/themeStorage.ts (same key, same accepted
 * values, same default). A test compares both implementations.
 */
(function () {
  var KEY = "ai-course.theme";
  var theme = "dark";
  try {
    var stored = window.localStorage.getItem(KEY);
    if (stored === "dark" || stored === "light") theme = stored;
  } catch (e) {
    /* storage unavailable or throwing: keep the Dark default */
  }
  var root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
})();
