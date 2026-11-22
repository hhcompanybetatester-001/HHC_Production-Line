try {
  const plannerTheme = localStorage.getItem('clip-theme');
  if (plannerTheme === 'light' || plannerTheme === 'dark') {
    document.documentElement.dataset.theme = plannerTheme;
  }
} catch {
  // A blocked preference store still allows the system theme.
}

