import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildDicom } from './dicom.js';
import { parseDicom, instancesFromStow } from './dicom-parse.js';
import { buildMultipart, parseMultipart, getBoundary } from './dicomweb-http.js';
import { createMockServer } from './mock-dicomweb.js';
import { normalizeStudy, normalizeSeries, normalizeInstance } from './pacs.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return response;
    } catch {
      // gateway not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function sampleDicom() {
  const pixels = Buffer.alloc(4 * 4, 128);
  return buildDicom(
    [
      ['00080060', 'CS', 'CT'],
      ['00100010', 'PN', 'TEST^PATIENT'],
      ['00100020', 'LO', 'TEST-1'],
      ['0020000D', 'UI', '1.2.3.4.5'],
      ['0020000E', 'UI', '1.2.3.4.5.6'],
      ['00080018', 'UI', '1.2.3.4.5.6.7'],
      ['00280010', 'US', 4],
      ['00280011', 'US', 4],
      ['00280100', 'US', 8],
      ['00280101', 'US', 8],
      ['00280102', 'US', 7],
      ['00280103', 'US', 0],
      ['7fe00010', 'OW', pixels],
    ],
    { sopInstanceUid: '1.2.3.4.5.6.7' },
  );
}

test('DICOM writer and parser round-trip', () => {
  const file = sampleDicom();
  assert.equal(file.toString('latin1', 128, 132), 'DICM');
  const parsed = parseDicom(file);
  assert.equal(parsed.transferSyntaxUid, '1.2.840.10008.1.2.1');
  assert.equal(parsed.tags['00100010'], 'TEST^PATIENT');
  assert.equal(parsed.tags['0020000d'], '1.2.3.4.5');
  assert.equal(parsed.tags['00080060'], 'CT');
  assert.equal(parsed.pixelDataOffset, file.length - 16);
  assert.equal(file.length - parsed.pixelDataOffset, 16);
});

test('multipart helpers', () => {
  const { body, boundary } = buildMultipart([
    { contentType: 'application/dicom', body: sampleDicom() },
    { contentType: 'application/dicom', body: Buffer.from('second') },
  ]);
  assert.equal(getBoundary(`multipart/related; boundary=${boundary}`), boundary);
  const parts = parseMultipart(body, `multipart/related; type="application/dicom"; boundary=${boundary}`);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].contentType, 'application/dicom');
  assert.equal(parts[0].body.toString('latin1', 128, 132), 'DICM');
  assert.equal(parts[1].body.toString(), 'second');
});

test('STOW multipart parsing finds the instances', () => {
  const { body, boundary } = buildMultipart([{ contentType: 'application/dicom', body: sampleDicom() }]);
  const instances = instancesFromStow(body, `multipart/related; type="application/dicom"; boundary=${boundary}`);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].tags['00080018'], '1.2.3.4.5.6.7');
});

test('DICOM JSON normalisation tolerates missing attributes', () => {
  const study = normalizeStudy({
    '0020000D': { vr: 'UI', Value: ['1.2.3'] },
    '00100010': { vr: 'PN', Value: [{ Alphabetic: 'DOE^JANE' }] },
    '00080020': { vr: 'DA', Value: ['20260101'] },
    '00080061': { vr: 'CS', Value: ['CT', 'MR'] },
  });
  assert.equal(study.studyInstanceUID, '1.2.3');
  assert.equal(study.patientName, 'DOE^JANE');
  assert.deepEqual(study.modalities, ['CT', 'MR']);
  assert.equal(study.instanceCount, 0);

  assert.equal(normalizeSeries({}).seriesInstanceUID, '');
  assert.equal(normalizeInstance({ '00280008': { vr: 'IS', Value: ['12'] } }).numberOfFrames, 12);
});

test('gateway ↔ demo DICOMweb end to end', async (t) => {
  const mockPort = await freePort();
  const gatewayPort = await freePort();
  const mock = createMockServer({ quiet: true });
  await new Promise((resolve) => mock.listen(mockPort, '127.0.0.1', resolve));

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf-viewer-test-'));
  const gateway = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(gatewayPort),
      HOST: '127.0.0.1',
      INF_VIEWER_DATA_DIR: dataDir,
      PACS_DICOMWEB_ROOT: `http://127.0.0.1:${mockPort}/dicomweb`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let gatewayLog = '';
  gateway.stdout.on('data', (chunk) => {
    gatewayLog += chunk.toString();
  });
  gateway.stderr.on('data', (chunk) => {
    gatewayLog += chunk.toString();
  });

  const base = `http://127.0.0.1:${gatewayPort}`;

  t.after(async () => {
    gateway.kill('SIGTERM');
    await new Promise((resolve) => gateway.once('exit', resolve));
    await new Promise((resolve) => mock.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  try {
    await waitFor(`${base}/api/health`);
  } catch (error) {
    throw new Error(`Gateway did not start.\n${gatewayLog}\n${error.message}`);
  }

  await t.test('health probe reports the configured DICOMweb endpoint', async () => {
    const response = await fetch(`${base}/api/health?probe=1`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.config.mode, 'live');
    assert.equal(payload.config.roots.qido, `http://127.0.0.1:${mockPort}/dicomweb`);
    assert.equal(payload.config.hasSecret, false);
    assert.equal(payload.probe.ok, true, payload.probe.error);
    assert.ok(payload.probe.resultCount >= 1);
  });

  let studyUID;
  let seriesUID;

  await t.test('QIDO studies search filters by patient name', async () => {
    const response = await fetch(`${base}/api/studies?patientName=${encodeURIComponent('CHEN*')}`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.count, 1);
    const [study] = payload.results;
    studyUID = study.studyInstanceUID;
    assert.equal(study.patientName, 'CHEN^WEI MING');
    assert.equal(study.instanceCount, 37);
    assert.deepEqual(study.modalities, ['CT']);
    assert.equal(study.studyDate, '20260512');
  });

  await t.test('QIDO date range and paging are forwarded', async () => {
    const response = await fetch(`${base}/api/studies?dateFrom=2026-01-01&dateTo=2026-12-31&limit=2&offset=0`);
    const payload = await response.json();
    assert.equal(payload.count, 2);
    const secondPage = await fetch(`${base}/api/studies?limit=2&offset=2`);
    const second = await secondPage.json();
    assert.equal(second.offset, 2);
    assert.equal(second.limit, 2);
  });

  await t.test('series and instances are sorted by number', async () => {
    const seriesResponse = await fetch(`${base}/api/studies/${studyUID}/series`);
    const seriesPayload = await seriesResponse.json();
    assert.equal(seriesPayload.count, 3);
    assert.deepEqual(
      seriesPayload.results.map((item) => item.seriesNumber),
      [1, 2, 3],
    );
    seriesUID = seriesPayload.results[0].seriesInstanceUID;
    assert.equal(seriesPayload.results[0].instanceCount, 24);

    const instanceResponse = await fetch(`${base}/api/studies/${studyUID}/series/${seriesUID}/instances`);
    const instancePayload = await instanceResponse.json();
    assert.equal(instancePayload.count, 24);
    assert.equal(instancePayload.results[0].instanceNumber, 1);
    assert.equal(instancePayload.results[23].instanceNumber, 24);
    assert.equal(instancePayload.results[0].rows, 256);
  });

  await t.test('WADO-RS instances are unwrapped to DICOM Part 10', async () => {
    const listResponse = await fetch(`${base}/api/studies/${studyUID}/series/${seriesUID}/instances`);
    const { results } = await listResponse.json();
    const instance = results[0];

    const response = await fetch(
      `${base}/api/instance?study=${studyUID}&series=${seriesUID}&instance=${instance.sopInstanceUID}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/dicom');
    const buffer = Buffer.from(await response.arrayBuffer());
    const parsed = parseDicom(buffer);
    assert.equal(parsed.tags['0020000d'], studyUID);
    assert.equal(parsed.tags['0020000e'], seriesUID);
    assert.equal(parsed.tags['00080018'], instance.sopInstanceUID);
    assert.equal(buffer.length - parsed.pixelDataOffset, 256 * 256);
  });

  await t.test('rendered thumbnails come back as images', async () => {
    const response = await fetch(`${base}/api/thumbnail?study=${studyUID}&series=${seriesUID}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^image\//);
    const buffer = Buffer.from(await response.arrayBuffer());
    assert.deepEqual([...buffer.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  });

  await t.test('STOW-RS send is accepted and is idempotent', async () => {
    const response = await fetch(`${base}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ studyInstanceUID: studyUID, seriesInstanceUID: seriesUID }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.retrieved, 24);
    assert.equal(payload.stow.status, 200);

    const after = await fetch(`${base}/api/studies?studyInstanceUID=${studyUID}`);
    const afterPayload = await after.json();
    assert.equal(afterPayload.results[0].instanceCount, 37, 'duplicates must not inflate the study');
  });

  await t.test('bad connection settings are rejected', async () => {
    const response = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dicomwebRoot: 'not-a-url' }),
    });
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.match(payload.error, /valid URL|required/i);
  });

  await t.test('unknown API routes return JSON 404', async () => {
    const response = await fetch(`${base}/api/nope`);
    assert.equal(response.status, 404);
    const payload = await response.json();
    assert.match(payload.error, /No such endpoint/);
  });
});
