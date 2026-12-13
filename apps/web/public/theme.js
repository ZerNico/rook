// Resolve the theme before first paint. Served same-origin so a strict CSP (no inline scripts) works.
// Storage may be blocked; fall back to the system preference.
;(function () {
  let stored = null
  try {
    stored = localStorage.getItem('rook:theme')
  } catch {
    // storage blocked: fall back to the system preference
  }
  const dark =
    stored === 'dark' ||
    (stored !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
})()
