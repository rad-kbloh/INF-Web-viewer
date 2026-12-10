/** Thin wrapper around the gateway API (same origin, /api/*). */

async function request(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 400) };
    }
  }
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (${response.status})`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export const api = {
  health: (probe = false) => request(`/api/health${probe ? '?probe=1' : ''}`),
  getConfig: () => request('/api/config'),
  saveConfig: (config) =>
    request('/api/config', { method: 'POST', body: JSON.stringify(config) }),

  searchStudies: (filters) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(filters || {})) {
      if (value === undefined || value === null || value === '') continue;
      params.set(key, String(value));
    }
    return request(`/api/studies?${params.toString()}`);
  },

  series: (studyUID) => request(`/api/studies/${encodeURIComponent(studyUID)}/series`),
  instances: (studyUID, seriesUID) =>
    request(
      `/api/studies/${encodeURIComponent(studyUID)}/series/${encodeURIComponent(seriesUID)}/instances`,
    ),

  instanceUrl: ({ studyInstanceUID, seriesInstanceUID, sopInstanceUID }) =>
    `/api/instance?study=${encodeURIComponent(studyInstanceUID)}&series=${encodeURIComponent(
      seriesInstanceUID,
    )}&instance=${encodeURIComponent(sopInstanceUID)}`,

  thumbnailUrl: ({ studyInstanceUID, seriesInstanceUID, sopInstanceUID }) =>
    `/api/thumbnail?study=${encodeURIComponent(studyInstanceUID)}&series=${encodeURIComponent(
      seriesInstanceUID,
    )}&instance=${encodeURIComponent(sopInstanceUID)}`,

  send: (payload) => request('/api/send', { method: 'POST', body: JSON.stringify(payload) }),
};

/** DICOM DA (YYYYMMDD) → YYYY-MM-DD for display. */
export function formatDate(value) {
  if (!value || value.length !== 8) return value || '—';
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

/** DICOM TM (HHMMSS.frac) → HH:MM. */
export function formatTime(value) {
  if (!value || value.length < 4) return '';
  return `${value.slice(0, 2)}:${value.slice(2, 4)}`;
}

export function formatName(value) {
  if (!value) return '(no name)';
  return value.replaceAll('^', ' ').replace(/\s+/g, ' ').trim();
}
