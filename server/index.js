/**
 * INF Web Viewer gateway.
 *
 * The browser never talks to the PACS directly: it calls this same-origin
 * gateway, which forwards QIDO-RS / WADO-RS / STOW-RS to the configured
 * DICOMweb root and injects the HTTP credentials. That keeps CORS, self-signed
 * certificates and PACS credentials out of the browser, and it is still AE
 * Title free.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, publicConfig, setConfig, configFilePath, resolvedRoots } from './config.js';
import {
  searchStudies,
  searchSeries,
  searchInstances,
  retrieveInstance,
  retrieveThumbnail,
  stowInstances,
} from './pacs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 32 * 1024 * 1024;
const MAX_SEND_INSTANCES = Number(process.env.PACS_MAX_SEND_INSTANCES || 250);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function requireParam(params, name) {
  const value = params.get(name);
  if (!value) throw Object.assign(new Error(`Missing required parameter: ${name}`), { status: 400 });
  return value;
}

async function handleProbe() {
  const config = getConfig();
  const started = Date.now();
  try {
    const { results } = await searchStudies(config, { limit: 1, offset: 0, timeout: 15000 });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      resultCount: results.length,
      sampleStudy: results[0] || null,
    };
  } catch (error) {
    return { ok: false, latencyMs: Date.now() - started, error: error.message };
  }
}

async function handleSend(input) {
  const config = getConfig();
  if (!input?.studyInstanceUID) {
    throw Object.assign(new Error('studyInstanceUID is required'), { status: 400 });
  }

  let instances;
  if (Array.isArray(input.sopInstanceUIDs) && input.sopInstanceUIDs.length) {
    instances = input.sopInstanceUIDs.map((sopInstanceUID) => ({
      studyInstanceUID: input.studyInstanceUID,
      seriesInstanceUID: input.seriesInstanceUID,
      sopInstanceUID,
    }));
  } else if (input.seriesInstanceUID) {
    instances = await searchInstances(config, input.studyInstanceUID, input.seriesInstanceUID);
  } else {
    const series = await searchSeries(config, input.studyInstanceUID);
    instances = [];
    for (const item of series) {
      const list = await searchInstances(config, input.studyInstanceUID, item.seriesInstanceUID);
      instances.push(...list);
    }
  }

  if (instances.length === 0) {
    throw Object.assign(new Error('No instances found to send'), { status: 404 });
  }
  if (instances.length > MAX_SEND_INSTANCES) {
    throw Object.assign(
      new Error(`Refusing to push ${instances.length} instances in one request (limit ${MAX_SEND_INSTANCES}).`),
      { status: 413 },
    );
  }

  const buffers = [];
  const failures = [];
  for (const instance of instances) {
    try {
      const { body } = await retrieveInstance(config, instance);
      buffers.push(body);
    } catch (error) {
      failures.push({ instance: instance.sopInstanceUID, error: error.message });
    }
  }

  if (buffers.length === 0) {
    throw Object.assign(new Error(`Could not retrieve any instance: ${failures[0]?.error || 'unknown error'}`), {
      status: 502,
    });
  }

  const result = await stowInstances(config, buffers);
  return {
    requested: instances.length,
    retrieved: buffers.length,
    retrieveFailures: failures,
    stow: result,
  };
}

async function serveStatic(req, res, pathname) {
  if (!fs.existsSync(DIST_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(
      'The web bundle has not been built yet.\n\n' +
        'Development:  npm run dev   (open http://localhost:5173)\n' +
        'Production:   npm run build && npm start   (open http://localhost:8080)\n',
    );
    return;
  }

  const relative = decodeURIComponent(pathname).replace(/^\/+/, '');
  const candidate = path.resolve(DIST_DIR, relative || 'index.html');
  if (!candidate.startsWith(DIST_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  let filePath = candidate;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html'); // SPA fallback
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const params = url.searchParams;

  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '600',
    });
    res.end();
    return;
  }

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method not allowed');
      return;
    }
    await serveStatic(req, res, pathname);
    return;
  }

  try {
    if (pathname === '/api/health') {
      const config = getConfig();
      const payload = { config: publicConfig(config), probe: null };
      if (params.get('probe') === '1') payload.probe = await handleProbe();
      json(res, 200, payload);
      return;
    }

    if (pathname === '/api/config') {
      if (req.method === 'GET') {
        json(res, 200, publicConfig(getConfig()));
        return;
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = setConfig(body);
        if (!result.ok) {
          json(res, 400, { error: result.error });
          return;
        }
        const probe = await handleProbe();
        json(res, 200, { config: publicConfig(getConfig()), probe });
        return;
      }
      json(res, 405, { error: 'Method not allowed' });
      return;
    }

    if (pathname === '/api/studies') {
      const { results, elapsedMs } = await searchStudies(getConfig(), {
        patientName: params.get('patientName') || undefined,
        patientId: params.get('patientId') || undefined,
        accessionNumber: params.get('accessionNumber') || undefined,
        studyDescription: params.get('studyDescription') || undefined,
        studyInstanceUID: params.get('studyInstanceUID') || undefined,
        modality: params.get('modality') || undefined,
        studyDate: params.get('studyDate') || undefined,
        dateFrom: params.get('dateFrom') || undefined,
        dateTo: params.get('dateTo') || undefined,
        fuzzy: params.get('fuzzy') === '1',
        limit: Number(params.get('limit') || 50),
        offset: Number(params.get('offset') || 0),
      });
      json(res, 200, {
        results,
        count: results.length,
        offset: Number(params.get('offset') || 0),
        limit: Number(params.get('limit') || 50),
        elapsedMs,
      });
      return;
    }

    let match = /^\/api\/studies\/([^/]+)\/series$/.exec(pathname);
    if (match) {
      const series = await searchSeries(getConfig(), decodeURIComponent(match[1]));
      json(res, 200, { results: series, count: series.length });
      return;
    }

    match = /^\/api\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(pathname);
    if (match) {
      const instances = await searchInstances(
        getConfig(),
        decodeURIComponent(match[1]),
        decodeURIComponent(match[2]),
      );
      json(res, 200, { results: instances, count: instances.length });
      return;
    }

    if (pathname === '/api/instance') {
      const { body } = await retrieveInstance(getConfig(), {
        studyInstanceUID: requireParam(params, 'study'),
        seriesInstanceUID: requireParam(params, 'series'),
        sopInstanceUID: requireParam(params, 'instance'),
      });
      res.writeHead(200, {
        'Content-Type': 'application/dicom',
        'Content-Length': body.length,
        'Cache-Control': 'private, max-age=600',
      });
      res.end(body);
      return;
    }

    if (pathname === '/api/thumbnail') {
      try {
        const { body, contentType } = await retrieveThumbnail(getConfig(), {
          studyInstanceUID: requireParam(params, 'study'),
          seriesInstanceUID: params.get('series') || undefined,
          sopInstanceUID: params.get('instance') || undefined,
        });
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': body.length,
          'Cache-Control': 'private, max-age=600',
        });
        res.end(body);
      } catch (error) {
        res.writeHead(error.status === 404 ? 404 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(error.message);
      }
      return;
    }

    if (pathname === '/api/send') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = await readJsonBody(req);
      const result = await handleSend(body);
      json(res, 200, result);
      return;
    }

    json(res, 404, { error: `No such endpoint: ${pathname}` });
  } catch (error) {
    const status = error.status || 502;
    if (status >= 500) console.error(`[gateway] ${req.method} ${pathname} failed:`, error.message);
    json(res, status, {
      error: error.message,
      upstreamStatus: error.upstreamStatus,
      hint:
        status === 401 || status === 403
          ? 'The PACS rejected the credentials. Check the authentication settings.'
          : status === 502
            ? 'Check that the DICOMweb base URL is reachable from this machine (QIDO-RS under <base>/studies).'
            : undefined,
    });
  }
});

server.listen(PORT, HOST, () => {
  const config = getConfig();
  const roots = resolvedRoots(config);
  console.log(`[gateway] INF Web Viewer gateway on http://${HOST}:${PORT}`);
  console.log(`[gateway] QIDO-RS: ${roots.qido || '(not set)'}`);
  console.log(`[gateway] WADO-RS: ${roots.wado || '(not set)'}`);
  console.log(`[gateway] STOW-RS: ${roots.stow || '(not set)'}`);
  if (config.source === 'demo') {
    console.log('[gateway] No PACS configured — using the bundled demo data.');
    console.log(`[gateway] Start it with: npm run mock   (${roots.qido})`);
  }
  console.log(`[gateway] Configuration file: ${configFilePath()}`);
});
