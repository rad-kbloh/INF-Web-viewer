/**
 * Connection configuration for the DICOMweb endpoint.
 *
 * Everything a PACS needs is a base URL + HTTP credentials: DICOMweb has no
 * AE Title, no association negotiation and no destination AE registration.
 */
import fs from 'node:fs';
import path from 'node:path';
import { trimUrl } from './dicomweb-http.js';

const DATA_DIR = process.env.INF_VIEWER_DATA_DIR || path.join(process.cwd(), '.data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const MOCK_PORT = Number(process.env.MOCK_PORT || 8042);
export const DEMO_ROOT = `http://127.0.0.1:${MOCK_PORT}/dicomweb`;

const AUTH_TYPES = new Set(['none', 'basic', 'bearer', 'header']);

function envValue(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function envConfig() {
  const dicomwebRoot = trimUrl(envValue('PACS_DICOMWEB_ROOT', 'DICOMWEB_ROOT'));
  return {
    dicomwebRoot,
    qidoRoot: trimUrl(envValue('PACS_QIDO_ROOT', 'QIDO_ROOT')),
    wadoRoot: trimUrl(envValue('PACS_WADO_ROOT', 'WADO_ROOT')),
    stowRoot: trimUrl(envValue('PACS_STOW_ROOT', 'STOW_ROOT')),
    authType: (envValue('PACS_AUTH_TYPE') || 'none').toLowerCase(),
    username: envValue('PACS_USERNAME') || '',
    password: envValue('PACS_PASSWORD') || '',
    token: envValue('PACS_TOKEN', 'PACS_BEARER_TOKEN') || '',
    headerName: envValue('PACS_AUTH_HEADER_NAME') || '',
    headerValue: envValue('PACS_AUTH_HEADER_VALUE') || '',
    tlsInsecure: /^(1|true|yes)$/i.test(envValue('PACS_TLS_INSECURE') || ''),
    source: 'env',
  };
}

function normalise(raw = {}) {
  const dicomwebRoot = trimUrl(raw.dicomwebRoot);
  const qidoRoot = trimUrl(raw.qidoRoot);
  const wadoRoot = trimUrl(raw.wadoRoot);
  const stowRoot = trimUrl(raw.stowRoot);
  const authType = AUTH_TYPES.has(String(raw.authType || '').toLowerCase())
    ? String(raw.authType).toLowerCase()
    : 'none';

  return {
    dicomwebRoot,
    qidoRoot,
    wadoRoot,
    stowRoot,
    authType,
    username: raw.username || '',
    password: raw.password || '',
    token: raw.token || '',
    headerName: raw.headerName || '',
    headerValue: raw.headerValue || '',
    tlsInsecure: Boolean(raw.tlsInsecure),
    source: raw.source || 'ui',
  };
}

/** Roots actually used for requests, with per-service overrides. */
export function resolvedRoots(config) {
  const base = config.dicomwebRoot || '';
  return {
    qido: config.qidoRoot || base,
    wado: config.wadoRoot || base,
    stow: config.stowRoot || base,
  };
}

export function authHeaders(config) {
  switch (config.authType) {
    case 'basic':
      return {
        Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`,
      };
    case 'bearer':
      return { Authorization: `Bearer ${config.token}` };
    case 'header':
      return config.headerName ? { [config.headerName]: config.headerValue } : {};
    default:
      return {};
  }
}

export function publicConfig(config) {
  const roots = resolvedRoots(config);
  return {
    mode: config.source === 'demo' ? 'demo' : 'live',
    dicomwebRoot: config.dicomwebRoot,
    roots,
    authType: config.authType,
    username: config.username,
    headerName: config.headerName,
    tlsInsecure: config.tlsInsecure,
    hasSecret: Boolean(config.password || config.token || config.headerValue),
    source: config.source,
    configurable: true,
  };
}

export function validateConfigUpdate(input = {}) {
  const candidate = normalise({ ...input });
  const urls = [candidate.dicomwebRoot, candidate.qidoRoot, candidate.wadoRoot, candidate.stowRoot].filter(Boolean);
  if (urls.length === 0) {
    return { ok: false, error: 'A DICOMweb base URL is required (for example https://pacs.example.org/dicomweb).' };
  }
  if (!candidate.qidoRoot && !candidate.dicomwebRoot) {
    return { ok: false, error: 'A QIDO-RS URL is required when no DICOMweb base URL is set.' };
  }
  for (const value of urls) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return { ok: false, error: `Not a valid URL: ${value}` };
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      return { ok: false, error: `Only http:// and https:// URLs are supported: ${value}` };
    }
  }
  if (candidate.authType === 'basic' && !candidate.username) {
    return { ok: false, error: 'Basic authentication needs a username.' };
  }
  if (candidate.authType === 'bearer' && !candidate.token) {
    return { ok: false, error: 'Bearer authentication needs a token.' };
  }
  if (candidate.authType === 'header' && (!candidate.headerName || !candidate.headerValue)) {
    return { ok: false, error: 'Custom header authentication needs both a header name and value.' };
  }
  return { ok: true, config: candidate };
}

function readStoredConfig() {
  try {
    const text = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(text);
    return { ...parsed, source: 'stored' };
  } catch {
    return null;
  }
}

function writeStoredConfig(config) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const { source, ...persisted } = config;
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(persisted, null, 2), { mode: 0o600 });
  } catch (error) {
    console.warn(`[config] could not persist configuration: ${error.message}`);
  }
}

function initialConfig() {
  const fromEnv = envConfig();
  const hasEnv = Boolean(fromEnv.dicomwebRoot || fromEnv.qidoRoot);
  const stored = readStoredConfig();
  if (hasEnv) return normalise({ ...(stored || {}), ...fromEnv, source: 'env' });
  if (stored && (stored.dicomwebRoot || stored.qidoRoot)) return normalise(stored);
  return normalise({ dicomwebRoot: DEMO_ROOT, source: 'demo' });
}

let current = initialConfig();

export function getConfig() {
  return current;
}

export function setConfig(input) {
  // Secrets are never sent back to the browser, so an empty value keeps the
  // one that is already stored instead of wiping it.
  const merged = { ...input };
  for (const key of ['password', 'token', 'headerValue']) {
    if (!merged[key]) merged[key] = current[key] || '';
  }
  const result = validateConfigUpdate(merged);
  if (!result.ok) return result;
  current = { ...result.config, source: 'ui' };
  writeStoredConfig(current);
  return { ok: true, config: current };
}

export function configFilePath() {
  return CONFIG_FILE;
}
