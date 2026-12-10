import { start } from './app.js';

start().catch((error) => {
  console.error('[app] failed to start', error);
  const results = document.getElementById('results');
  if (results) {
    results.innerHTML = `<div class="status-line error">Startup failed: ${String(error?.message || error)}</div>`;
  }
});
