(() => {
  const root = document.documentElement;
  const preference = window.matchMedia('(prefers-color-scheme: dark)');
  const storageKey = 'iouu-theme';
  let savedTheme;
  try { savedTheme = localStorage.getItem(storageKey); } catch { /* Storage is optional. */ }
  if (savedTheme !== 'dark' && savedTheme !== 'light') savedTheme = null;

  function applyTheme() {
    root.dataset.theme = savedTheme || (preference.matches ? 'dark' : 'light');
    const button = document.querySelector('#theme-toggle');
    if (!button) return;
    const dark = root.dataset.theme === 'dark';
    button.setAttribute('aria-pressed', String(dark));
    button.setAttribute('aria-label', dark ? '切换至浅色模式' : '切换至深色模式');
  }

  applyTheme();
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme();
    document.querySelector('#theme-toggle').addEventListener('click', () => {
      savedTheme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(storageKey, savedTheme); } catch { /* In-memory preference still works. */ }
      applyTheme();
    });
    preference.addEventListener('change', applyTheme);
    window.addEventListener('storage', (event) => {
      if (event.key !== storageKey) return;
      savedTheme = ['dark', 'light'].includes(event.newValue) ? event.newValue : null;
      applyTheme();
    });
  });
})();
