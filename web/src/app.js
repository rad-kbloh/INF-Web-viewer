/** UI controller: study search, series rail, viewer, connection settings. */
import { api, formatDate, formatTime, formatName } from './api.js';
import { StudyViewer } from './viewer.js';

const $ = (selector) => document.querySelector(selector);

const state = {
  config: null,
  filters: {},
  offset: 0,
  limit: 25,
  results: [],
  study: null,
  series: [],
  activeSeriesUID: null,
  viewer: null,
  seriesCache: new Map(),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

let toastTimer = null;

function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 5200);
}

function setConnectionStatus(ok, label) {
  $('#conn-dot').className = `dot ${ok ? 'ok' : 'bad'}`;
  $('#conn-label').textContent = label;
  $('#conn-label').title = label;
}

function renderRoots(config) {
  const roots = config?.roots || {};
  $('#footer-roots').textContent = roots.qido ? `QIDO ${roots.qido}` : '';
  $('#footer-roots').title = [
    `QIDO: ${roots.qido || '-'}`,
    `WADO: ${roots.wado || '-'}`,
    `STOW: ${roots.stow || '-'}`,
  ].join('\n');
  const badge = $('#mode-badge');
  badge.textContent = config?.mode === 'demo' ? 'demo data' : 'live PACS';
  badge.className = `badge ${config?.mode === 'demo' ? 'demo' : 'live'}`;
}

async function refreshHealth(probe = true) {
  try {
    const health = await api.health(probe);
    state.config = health.config;
    renderRoots(health.config);
    if (!health.probe) {
      setConnectionStatus(true, 'Gateway ready');
      return health;
    }
    const { probe: result } = health;
    if (result?.ok) {
      setConnectionStatus(
        true,
        `${health.config.mode === 'demo' ? 'Demo DICOMweb' : 'Connected'} · ${result.latencyMs} ms · ${
          result.resultCount
        } study match${result.resultCount === 1 ? '' : 'es'}`
      );
    } else {
      setConnectionStatus(false, `PACS unreachable — ${result?.error || 'unknown error'}`);
    }
    return health;
  } catch (error) {
    setConnectionStatus(false, `Gateway unreachable — ${error.message}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Study search
// ---------------------------------------------------------------------------

function readFilters() {
  const form = $('#search-form');
  const data = new FormData(form);
  const filters = {};
  for (const [key, value] of data.entries()) {
    if (key === 'fuzzy') continue;
    if (typeof value === 'string' && value.trim()) filters[key] = value.trim();
  }
  if (form.elements.fuzzy?.checked) filters.fuzzy = '1';
  return filters;
}

async function runSearch({ resetOffset = true } = {}) {
  if (resetOffset) state.offset = 0;
  state.filters = readFilters();
  $('#btn-search').disabled = true;
  $('#result-meta').textContent = 'Searching…';
  $('#results').innerHTML = '<div class="status-line">Querying QIDO-RS…</div>';

  try {
    const payload = await api.searchStudies({
      ...state.filters,
      limit: state.limit,
      offset: state.offset,
    });
    state.results = payload.results || [];
    renderResults(payload);
    renderPager(payload.count);
    if (state.results.length === 0) {
      $('#results').innerHTML =
        '<div class="empty"><p>No studies matched those filters.</p><p class="muted">Check the patient ID / date range, or widen the search. INFINITT fuzzy matching uses <code>*</code>, <code>,</code>, <code>+</code>, <code>=</code>, <code>!</code> and <code>^</code>.</p></div>';
    }
    if (payload.elapsedMs) $('#result-meta').textContent += ` · ${payload.elapsedMs} ms`;
  } catch (error) {
    state.results = [];
    $('#results').innerHTML = `<div class="status-line error">${escapeHtml(error.message)}${
      error.data?.hint ? `<br /><span class="muted">${escapeHtml(error.data.hint)}</span>` : ''
    }</div>`;
    $('#result-meta').textContent = 'Search failed';
    setConnectionStatus(false, error.message);
  } finally {
    $('#btn-search').disabled = false;
  }
}

function renderPager(count) {
  $('#prev-page').disabled = state.offset === 0;
  $('#next-page').disabled = count < state.limit;
  $('#page-label').textContent = `page ${Math.floor(state.offset / state.limit) + 1}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderResults(payload) {
  const container = $('#results');
  container.innerHTML = '';
  $('#result-meta').textContent = `${payload.count} result${payload.count === 1 ? '' : 's'}`;

  for (const study of state.results) {
    const row = document.createElement('article');
    row.className = 'study-row';

    const modalityPills = (study.modalities || [])
      .map((modality) => `<span class="pill">${escapeHtml(modality)}</span>`)
      .join('');

    row.innerHTML = `
      <div class="thumb-slot"><div class="thumb-fallback">…</div></div>
      <div class="study-main">
        <strong>${escapeHtml(formatName(study.patientName))}</strong>
        <span>${escapeHtml(study.patientId || 'no Patient ID')}${
          study.birthDate ? ` · ${escapeHtml(study.sex || '')} ${formatDate(study.birthDate)}` : ''
        }</span>
        <span>${escapeHtml(study.description || 'No study description')}</span>
      </div>
      <div class="study-col date">
        <span>Study date</span>
        <div class="truncate">${formatDate(study.studyDate)}${
          study.studyTime ? ` ${formatTime(study.studyTime)}` : ''
        }</div>
        <div class="truncate muted">${escapeHtml(study.referringPhysician || '')}</div>
      </div>
      <div class="study-col accession">
        <span>Accession</span>
        <div class="truncate">${escapeHtml(study.accessionNumber || '—')}</div>
      </div>
      <div class="study-col modality">
        <span>Modality</span>
        <div>${modalityPills || '<span class="muted">—</span>'}</div>
        <div class="muted counts">${study.seriesCount || 0} ser · ${study.instanceCount || 0} img</div>
      </div>
      <div class="row-actions">
        <button class="btn small primary" data-action="open">Open</button>
        <button class="btn small ghost" data-action="send">Send</button>
      </div>
    `;

    row.querySelector('[data-action="open"]').addEventListener('click', () => openStudy(study));
    row.querySelector('[data-action="send"]').addEventListener('click', () => sendToPacs(study, null));

    container.appendChild(row);
    loadStudyThumbnail(study, row.querySelector('.thumb-slot'));
  }
}

async function loadStudyThumbnail(study, slot) {
  const url = `/api/thumbnail?study=${encodeURIComponent(study.studyInstanceUID)}`;
  const image = new Image();
  image.className = 'thumb';
  image.alt = `Preview of ${study.description || 'study'}`;
  image.addEventListener('load', () => {
    slot.replaceChildren(image);
  });
  image.addEventListener('error', () => {
    slot.innerHTML = '<div class="thumb-fallback">NO PREVIEW</div>';
  });
  image.src = url;
}

// ---------------------------------------------------------------------------
// Viewer
// ---------------------------------------------------------------------------

async function openStudy(study) {
  state.study = study;
  state.series = [];
  state.activeSeriesUID = null;
  state.seriesCache.clear();

  $('#viewer-patient').textContent = formatName(study.patientName);
  $('#viewer-study').textContent = `${formatDate(study.studyDate)} · ${study.description || ''} · ${
    study.accessionNumber || ''
  }`;
  $('#overlay-tl').innerHTML = `<div>${escapeHtml(formatName(study.patientName))}</div><div>${escapeHtml(
    study.patientId || ''
  )}</div><div>${escapeHtml(study.description || '')}</div>`;
  $('#overlay-tr').textContent = `${formatDate(study.studyDate)} ${formatTime(study.studyTime)}`;
  $('#overlay-bl').textContent = '';
  $('#image-counter').textContent = '—';
  $('#voi-readout').textContent = '';
  $('#viewer').classList.remove('hidden');
  $('#viewer').setAttribute('aria-hidden', 'false');
  $('#series-list').innerHTML = '<div class="status-line">Loading series…</div>';
  showViewerStatus('Loading series…');

  if (!state.viewer) {
    state.viewer = new StudyViewer({
      element: $('#viewport'),
      onImageChange: (index, total) => {
        $('#image-counter').textContent = `Image ${index + 1} / ${total}`;
      },
      onVoiChange: (voi) => {
        if (!voi) return;
        $('#voi-readout').textContent = `W ${Math.round(voi.upper - voi.lower)} · L ${Math.round(
          (voi.lower + voi.upper) / 2
        )}`;
      },
      onError: (message) => showViewerStatus(message, true),
    });
    await state.viewer.mount();
  }

  try {
    const payload = await api.series(study.studyInstanceUID);
    state.series = payload.results || [];
    renderSeriesRail();
    const first = state.series[0];
    if (first) await selectSeries(first);
    else showViewerStatus('This study has no series.', true);
  } catch (error) {
    showViewerStatus(`Could not load series: ${error.message}`, true);
    $('#series-list').innerHTML = `<div class="status-line error">${escapeHtml(error.message)}</div>`;
  }
}

function renderSeriesRail() {
  const rail = $('#series-list');
  rail.innerHTML = '';
  for (const series of state.series) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'series-item';
    button.dataset.seriesUid = series.seriesInstanceUID;
    button.innerHTML = `
      <span class="thumb-fallback">…</span>
      <span class="series-caption">
        <span>${escapeHtml(series.modality || 'OT')} ${escapeHtml(series.seriesNumber || '')}</span>
        <span class="muted">${series.instanceCount || 0}</span>
      </span>
      <span class="series-caption muted">${escapeHtml(series.description || series.bodyPart || '')}</span>
    `;
    button.addEventListener('click', () => selectSeries(series));
    rail.appendChild(button);

    const image = new Image();
    image.alt = series.description || 'series';
    image.addEventListener('load', () => {
      const placeholder = button.querySelector('.thumb-fallback');
      if (placeholder) placeholder.replaceWith(image);
    });
    image.src = `/api/thumbnail?study=${encodeURIComponent(
      state.study.studyInstanceUID
    )}&series=${encodeURIComponent(series.seriesInstanceUID)}`;
  }
}

async function selectSeries(series) {
  state.activeSeriesUID = series.seriesInstanceUID;
  for (const button of document.querySelectorAll('.series-item')) {
    button.classList.toggle('active', button.dataset.seriesUid === series.seriesInstanceUID);
  }
  showViewerStatus('Loading images…');
  try {
    let instances = state.seriesCache.get(series.seriesInstanceUID);
    if (!instances) {
      const payload = await api.instances(state.study.studyInstanceUID, series.seriesInstanceUID);
      instances = payload.results || [];
      state.seriesCache.set(series.seriesInstanceUID, instances);
    }
    if (!instances.length) throw new Error('series has no instances');
    $('#overlay-bl').textContent = `${series.modality || ''} · ${series.description || ''} · ${
      instances.length
    } images`;
    await state.viewer.loadSeries(instances);
    hideViewerStatus();
  } catch (error) {
    showViewerStatus(`Could not open series: ${error.message}`, true);
  }
}

function showViewerStatus(message, isError = false) {
  const el = $('#viewer-status');
  el.textContent = message;
  el.className = `viewer-status${isError ? ' error' : ''}`;
}

function hideViewerStatus() {
  $('#viewer-status').className = 'viewer-status hidden';
}

function closeViewer() {
  state.viewer?.stopCine();
  $('#btn-cine').classList.remove('active');
  $('#viewer').classList.add('hidden');
  $('#viewer').setAttribute('aria-hidden', 'true');
}

async function sendToPacs(study, series) {
  const target = series
    ? `series ${series.seriesNumber ?? ''} (${series.description || 'series'})`
    : 'the whole study';
  const confirmed = window.confirm(
    `Send ${target} of ${formatName(study.patientName)} back to the PACS using STOW-RS?\n\n` +
      'The gateway retrieves each instance with WADO-RS and pushes it to the configured STOW-RS root. ' +
      'No AE Title or DICOM association is used.'
  );
  if (!confirmed) return;

  const payload = { studyInstanceUID: study.studyInstanceUID };
  if (series) payload.seriesInstanceUID = series.seriesInstanceUID;

  toast('Sending to PACS via STOW-RS…');
  try {
    const result = await api.send(payload);
    const status = result.stow?.status;
    const ok = result.stow?.ok;
    toast(
      `${ok ? 'STOW-RS accepted' : 'STOW-RS returned an error'} ${status} · ${result.retrieved} image(s) sent` +
        (result.retrieveFailures?.length ? ` · ${result.retrieveFailures.length} retrieve failure(s)` : ''),
      ok ? 'ok' : 'bad'
    );
  } catch (error) {
    toast(`Send failed: ${error.message}`, 'bad');
  }
}

// ---------------------------------------------------------------------------
// Connection settings
// ---------------------------------------------------------------------------

function openSettings() {
  const config = state.config || {};
  const form = $('#settings-form');
  form.elements.dicomwebRoot.value = config.dicomwebRoot || '';
  form.elements.qidoRoot.value = config.roots?.qido || '';
  form.elements.wadoRoot.value = config.roots?.wado || '';
  form.elements.stowRoot.value = config.roots?.stow || '';
  form.elements.authType.value = config.authType || 'none';
  form.elements.username.value = config.username || '';
  form.elements.password.value = '';
  form.elements.token.value = '';
  form.elements.headerName.value = config.headerName || '';
  form.elements.headerValue.value = '';
  form.elements.tlsInsecure.checked = Boolean(config.tlsInsecure);
  $('#settings-status').textContent = config.hasSecret ? 'Stored credentials will be kept if left blank.' : '';
  $('#settings-status').className = 'settings-status';
  syncAuthBlocks();
  $('#settings-dialog').showModal();
}

function syncAuthBlocks() {
  const type = $('#settings-form').elements.authType.value;
  for (const block of document.querySelectorAll('.auth-block')) {
    block.hidden = block.dataset.auth !== type;
  }
}

function settingsPayload() {
  const form = $('#settings-form');
  const payload = {
    dicomwebRoot: form.elements.dicomwebRoot.value.trim(),
    qidoRoot: form.elements.qidoRoot.value.trim(),
    wadoRoot: form.elements.wadoRoot.value.trim(),
    stowRoot: form.elements.stowRoot.value.trim(),
    authType: form.elements.authType.value,
    username: form.elements.username.value.trim(),
    password: form.elements.password.value,
    token: form.elements.token.value.trim(),
    headerName: form.elements.headerName.value.trim(),
    headerValue: form.elements.headerValue.value,
    tlsInsecure: form.elements.tlsInsecure.checked,
  };
  return payload;
}

async function testConnection() {
  const status = $('#settings-status');
  status.textContent = 'Testing…';
  status.className = 'settings-status';
  try {
    // Persist first, then probe: the gateway only holds one connection.
    const saved = await api.saveConfig(settingsPayload());
    state.config = saved.config;
    renderRoots(saved.config);
    if (saved.probe?.ok) {
      status.textContent = `Connected in ${saved.probe.latencyMs} ms — ${
        saved.probe.resultCount
      } study match${saved.probe.resultCount === 1 ? '' : 'es'}${
        saved.probe.sampleStudy ? ` (latest: ${formatName(saved.probe.sampleStudy.patientName)})` : ''
      }`;
      status.className = 'settings-status ok';
      setConnectionStatus(true, 'Connected');
    } else {
      status.textContent = `Not reachable: ${saved.probe?.error || 'unknown error'}`;
      status.className = 'settings-status bad';
      setConnectionStatus(false, 'PACS unreachable');
    }
  } catch (error) {
    status.textContent = error.message;
    status.className = 'settings-status bad';
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

export async function start() {
  $('#search-form').addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch();
  });
  $('#btn-reset').addEventListener('click', () => {
    $('#search-form').reset();
    runSearch();
  });
  $('#prev-page').addEventListener('click', () => {
    state.offset = Math.max(0, state.offset - state.limit);
    runSearch({ resetOffset: false });
  });
  $('#next-page').addEventListener('click', () => {
    state.offset += state.limit;
    runSearch({ resetOffset: false });
  });

  $('#btn-settings').addEventListener('click', openSettings);
  $('#btn-cancel').addEventListener('click', () => $('#settings-dialog').close());
  $('#btn-test').addEventListener('click', testConnection);
  $('#settings-form').elements.authType.addEventListener('change', syncAuthBlocks);
  $('#settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = $('#settings-status');
    status.textContent = 'Saving…';
    try {
      const saved = await api.saveConfig(settingsPayload());
      state.config = saved.config;
      renderRoots(saved.config);
      $('#settings-dialog').close();
      toast(
        saved.probe?.ok ? 'Connected to DICOMweb endpoint' : `Saved, but PACS did not answer: ${saved.probe?.error}`,
        saved.probe?.ok ? 'ok' : 'bad'
      );
      refreshHealth(true);
      runSearch();
    } catch (error) {
      status.textContent = error.message;
      status.className = 'settings-status bad';
    }
  });

  $('#btn-close-viewer').addEventListener('click', closeViewer);
  $('#btn-send').addEventListener('click', () => {
    if (!state.study) return;
    const series = state.series.find((s) => s.seriesInstanceUID === state.activeSeriesUID) || null;
    sendToPacs(state.study, series);
  });

  for (const button of document.querySelectorAll('.tool[data-tool]')) {
    button.addEventListener('click', () => {
      state.viewer?.setTool(button.dataset.tool);
      for (const other of document.querySelectorAll('.tool[data-tool]')) {
        other.classList.toggle('active', other === button);
      }
    });
  }

  $('#btn-invert').addEventListener('click', () => {
    const inverted = state.viewer?.toggleInvert();
    $('#btn-invert').classList.toggle('active', Boolean(inverted));
  });
  $('#btn-view-reset').addEventListener('click', () => state.viewer?.resetView());
  $('#btn-cine').addEventListener('click', () => {
    const playing = state.viewer?.toggleCine();
    $('#btn-cine').classList.toggle('active', Boolean(playing));
    $('#btn-cine').textContent = playing ? '❚❚ Cine' : '▶ Cine';
  });

  document.addEventListener('keydown', (event) => {
    if ($('#viewer').classList.contains('hidden')) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    const key = event.key.toLowerCase();
    const toolByKey = { w: 'WindowLevel', p: 'Pan', z: 'Zoom', m: 'Length', b: 'Probe' };
    if (toolByKey[key]) {
      state.viewer?.setTool(toolByKey[key]);
      for (const button of document.querySelectorAll('.tool[data-tool]')) {
        button.classList.toggle('active', button.dataset.tool === toolByKey[key]);
      }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      state.viewer?.step(1);
      event.preventDefault();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      state.viewer?.step(-1);
      event.preventDefault();
    } else if (event.key === 'Escape') {
      closeViewer();
    }
  });

  window.addEventListener('resize', () => {
    if (!$('#viewer').classList.contains('hidden')) state.viewer?.resize();
  });

  const health = await refreshHealth(true);
  if (!health) {
    $('#results').innerHTML =
      '<div class="status-line error">The gateway is not answering. Start it with <code>npm run dev</code>.</div>';
    return;
  }
  await runSearch();
}
