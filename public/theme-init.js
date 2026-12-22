(() => {
  const root = document.documentElement;
  const colorMeta = document.querySelector('meta[name="theme-color"]');
  let preference = 'system';

  try {
    const stored = window.localStorage.getItem('mac-chat-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') preference = stored;
  } catch {
    // A disabled or blocked storage API should not prevent the app from starting.
  }

  const apply = () => {
    let dark = preference === 'dark';
    if (preference === 'system') {
      try { dark = window.matchMedia('(prefers-color-scheme: dark)').matches; } catch { dark = false; }
    }
    const theme = dark ? 'dark' : 'light';
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    colorMeta?.setAttribute('content', dark ? '#171918' : '#ffffff');
  };

  apply();
})();
