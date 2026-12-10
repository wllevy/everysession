// Runs before first paint: apply the saved theme and matching browser chrome color.
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.dataset.scheme ||= meta.media.includes('dark') ? 'dark' : 'light';
    const scheme = theme === 'auto' ? meta.dataset.scheme : theme;
    meta.content = scheme === 'dark' ? '#111113' : '#ffffff';
  }
}
try {
  applyTheme(JSON.parse(localStorage.getItem('everysession.theme')) || 'auto');
} catch {
  applyTheme('auto');
}
