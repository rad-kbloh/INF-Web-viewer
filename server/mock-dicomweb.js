/**
 * Demo DICOMweb server (QIDO-RS / WADO-RS / STOW-RS).
 *
 * It exists so the viewer can be demonstrated end-to-end without touching a
 * clinical PACS. Point the gateway at a real INFINITT DICOMweb root instead
 * (PACS_DICOMWEB_ROOT) to use live studies.
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { buildDicom, encodePngGrey, downscale } from './dicom.js';
import { parseDicom, instancesFromStow } from './dicom-parse.js';

const UID_ROOT = '1.2.826.0.1.3680043.10.1337';
let uidCounter = 0;
const nextUid = (kind) => `${UID_ROOT}.${kind}.${++uidCounter}`;

const SOP_CLASS = {
  CT: '1.2.840.10008.5.1.4.1.1.2',
  MR: '1.2.840.10008.5.1.4.1.1.4',
  CR: '1.2.840.10008.5.1.4.1.1.1',
  DX: '1.2.840.10008.5.1.4.1.1.1.1',
  US: '1.2.840.10008.5.1.4.1.1.6.1',
  SC: '1.2.840.10008.5.1.4.1.1.7',
};

// ---------------------------------------------------------------------------
// Synthetic pixel content
// ---------------------------------------------------------------------------

function noise(x, y, seed) {
  let h = (x * 374761393 + y * 668265263 + seed * 2246822519) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  return ((h ^ (h >>> 16)) & 0xff) / 255;
}

function clamp(value) {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

function renderPixels(series, instanceIndex) {
  const { rows, cols, kind } = series;
  const pixels = Buffer.alloc(rows * cols);
  const total = Math.max(1, series.count);
  const t = total > 1 ? instanceIndex / (total - 1) : 0;
  const cx = cols / 2;
  const cy = rows / 2;
  const seed = instanceIndex + series.seed * 97;

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const nx = (x - cx) / (cols / 2);
      const ny = (y - cy) / (rows / 2);
      const r = Math.hypot(nx, ny);
      let value;

      if (kind === 'ct') {
        value = 18 + 26 * (1 - r);
        if (r < 0.78) value = 105 + 14 * (1 - r) + 30 * noise(x, y, seed);
        const organOffset = 0.12 - 0.5 * t;
        if (Math.hypot(nx - organOffset, ny + 0.18) < 0.24) value = 148 + 22 * noise(x, y, seed);
        if (Math.hypot(nx + organOffset * 0.8, ny + 0.2) < 0.2) value = 132 + 20 * noise(x, y, seed);
        // spine
        if (Math.hypot(nx, ny - 0.52) < 0.16) value = 210;
        // moving hyperdense nodule
        const nodX = 0.42 - 0.8 * t;
        if (Math.hypot(nx - nodX, ny - 0.08) < 0.075) value = 245;
        if (r > 0.78 && r < 0.82) value = 40 + 20 * noise(x, y, seed);
      } else if (kind === 'mr') {
        value = 8 + 12 * noise(x, y, seed);
        if (r < 0.86) value = 92;
        if (r < 0.8) value = 128 + 18 * noise(x, y, seed);
        if (r < 0.56) value = 150 + 12 * noise(x, y, seed);
        // ventricles widen slightly across the stack
        const v = 0.09 + 0.02 * Math.sin(t * Math.PI);
        if (Math.hypot(nx - 0.1, ny + 0.05) < v) value = 40;
        if (Math.hypot(nx + 0.1, ny + 0.05) < v) value = 40;
        if (r > 0.86 && r < 0.92) value = 210;
      } else if (kind === 'cr') {
        value = 176 + 20 * noise(x, y, seed);
        const lung = ((nx + 0.34) ** 2) / 0.14 + (ny ** 2) / 0.3;
        const lung2 = ((nx - 0.34) ** 2) / 0.14 + (ny ** 2) / 0.3;
        if (lung < 1 || lung2 < 1) value = 34 + 22 * noise(x, y, seed);
        if (Math.abs(nx) < 0.09) value = 228;
        // ribs
        for (let i = -2; i <= 2; i++) {
          if (Math.abs(ny - i * 0.36 - 0.05 * t) < 0.045 && Math.abs(nx) > 0.12) value += 28;
        }
      } else if (kind === 'us') {
        const cone = Math.abs(nx) < 0.16 + (ny + 1) * 0.55;
        value = 12;
        if (cone && ny > -0.85) {
          value = 58 + 46 * noise(x, y, seed) - 20 * (ny + 1) * 0.4;
          if (Math.hypot(nx - 0.2, ny + 0.1) < 0.16) value = 128 + 12 * noise(x, y, seed);
          if (Math.hypot(nx + 0.24, ny - 0.25) < 0.1) value = 34 + 10 * noise(x, y, seed);
        }
      } else {
        value = 40 + 130 * (0.5 + 0.5 * Math.sin(nx * 3 + t * 2)) * (0.6 + 0.4 * (1 - Math.abs(ny)));
        if (Math.abs(nx) < 0.06) value = 235;
        value += 14 * noise(x, y, seed);
      }
      pixels[y * cols + x] = clamp(value);
    }
  }
  return pixels;
}

// ---------------------------------------------------------------------------
// Demo study catalogue
// ---------------------------------------------------------------------------

const studies = [];
const pixelCache = new Map();

const SERIES_PLAN = [
  {
    patientName: 'CHEN^WEI MING',
    patientId: 'INF-2026-0001',
    birthDate: '19710418',
    sex: 'M',
    studyDate: '20260512',
    studyTime: '093412',
    accession: 'ACC20260512',
    description: 'CT ABDOMEN WITH CONTRAST',
    referring: 'DR^TAN',
    institution: 'JOHOR GENERAL HOSPITAL',
    series: [
      { modality: 'CT', description: 'AXIAL 5MM', bodyPart: 'ABDOMEN', count: 24, kind: 'ct' },
      { modality: 'CT', description: 'CORONAL 3MM', bodyPart: 'ABDOMEN', count: 12, kind: 'ct' },
      { modality: 'CT', description: 'SCOUT', bodyPart: 'ABDOMEN', count: 1, kind: 'ct' },
    ],
  },
  {
    patientName: 'LIM^SIEW LING',
    patientId: 'INF-2026-0002',
    birthDate: '19850930',
    sex: 'F',
    studyDate: '20260603',
    studyTime: '141055',
    accession: 'ACC20260603',
    description: 'MRI BRAIN WITHOUT CONTRAST',
    referring: 'DR^RAJ',
    institution: 'JOHOR GENERAL HOSPITAL',
    series: [
      { modality: 'MR', description: 'T1 SAG', bodyPart: 'HEAD', count: 16, kind: 'mr' },
      { modality: 'MR', description: 'T2 AXIAL', bodyPart: 'HEAD', count: 16, kind: 'mr' },
    ],
  },
  {
    patientName: 'AHMAD^BIN ISMAIL',
    patientId: 'INF-2026-0003',
    birthDate: '19580822',
    sex: 'M',
    studyDate: '20260721',
    studyTime: '081200',
    accession: 'ACC20260721',
    description: 'CHEST PA ERECT',
    referring: 'DR^LEE',
    institution: 'KLINIK SEGAMAT',
    series: [{ modality: 'CR', description: 'PA ERECT', bodyPart: 'CHEST', count: 2, kind: 'cr' }],
  },
  {
    patientName: 'TAN^MEI FANG',
    patientId: 'INF-2026-0004',
    birthDate: '19920214',
    sex: 'F',
    studyDate: '20260809',
    studyTime: '102233',
    accession: 'ACC20260809',
    description: 'ULTRASOUND ABDOMEN',
    referring: 'DR^WONG',
    institution: 'JOHOR GENERAL HOSPITAL',
    series: [
      { modality: 'US', description: 'LIVER', bodyPart: 'ABDOMEN', count: 4, kind: 'us' },
      { modality: 'US', description: 'BILIARY', bodyPart: 'ABDOMEN', count: 4, kind: 'us' },
    ],
  },
  {
    patientName: 'WONG^KAH SENG',
    patientId: 'INF-2026-0005',
    birthDate: '19661108',
    sex: 'M',
    studyDate: '20261030',
    studyTime: '154410',
    accession: 'ACC20261030',
    description: 'CT THORAX HRCT',
    referring: 'DR^NG',
    institution: 'JOHOR GENERAL HOSPITAL',
    series: [
      { modality: 'CT', description: 'AXIAL 1MM', bodyPart: 'CHEST', count: 30, kind: 'ct' },
      { modality: 'CT', description: 'SCOUT', bodyPart: 'CHEST', count: 1, kind: 'ct' },
    ],
  },
  {
    patientName: 'SITI^NURHALIZA',
    patientId: 'INF-2026-0006',
    birthDate: '20000117',
    sex: 'F',
    studyDate: '20261118',
    studyTime: '112045',
    accession: 'ACC20261118',
    description: 'KNEE RIGHT AP/LAT',
    referring: 'DR^GOH',
    institution: 'KLINIK SEGAMAT',
    series: [
      { modality: 'DX', description: 'RIGHT KNEE AP', bodyPart: 'KNEE', count: 3, kind: 'dx' },
      { modality: 'DX', description: 'RIGHT KNEE LATERAL', bodyPart: 'KNEE', count: 3, kind: 'dx' },
    ],
  },
];

for (const plan of SERIES_PLAN) {
  const study = {
    studyInstanceUid: nextUid('study'),
    patientName: plan.patientName,
    patientId: plan.patientId,
    birthDate: plan.birthDate,
    sex: plan.sex,
    studyDate: plan.studyDate,
    studyTime: plan.studyTime,
    accession: plan.accession,
    description: plan.description,
    referring: plan.referring,
    institution: plan.institution,
    series: [],
  };
  plan.series.forEach((definition, seriesIndex) => {
    const series = {
      seriesInstanceUid: nextUid('series'),
      seriesNumber: seriesIndex + 1,
      modality: definition.modality,
      description: definition.description,
      bodyPart: definition.bodyPart,
      kind: definition.kind,
      rows: 256,
      cols: 256,
      windowCenter: definition.kind === 'ct' ? 128 : 120,
      windowWidth: definition.kind === 'ct' ? 256 : 240,
      count: definition.count,
      seed: seriesIndex + 1,
      instances: [],
      study,
    };
    series.frameOfReferenceUid = nextUid('frame');
    for (let i = 0; i < definition.count; i++) {
      series.instances.push({
        sopInstanceUid: nextUid('instance'),
        sopClassUid: SOP_CLASS[definition.modality] || SOP_CLASS.SC,
        instanceNumber: i + 1,
        rows: series.rows,
        cols: series.cols,
        windowCenter: series.windowCenter,
        windowWidth: series.windowWidth,
        series,
        study,
      });
    }
    study.series.push(series);
  });
  studies.push(study);
}

function seriesPixels(series, instanceIndex) {
  const key = `${series.seriesInstanceUid}#${instanceIndex}`;
  if (!pixelCache.has(key)) pixelCache.set(key, renderPixels(series, instanceIndex));
  return pixelCache.get(key);
}

// ---------------------------------------------------------------------------
// DICOM Part 10 serialisation
// ---------------------------------------------------------------------------

function buildInstance(instance, frame) {
  const { series, study } = instance;
  const pixels = seriesPixels(series, instance.instanceNumber - 1);
  const imagePosition = [0, 0, (instance.instanceNumber - 1) * 2.5];
  const elements = [
    ['00080005', 'CS', 'ISO_IR 100'],
    ['00080016', 'UI', instance.sopClassUid],
    ['00080018', 'UI', instance.sopInstanceUid],
    ['00080020', 'DA', study.studyDate],
    ['00080030', 'TM', study.studyTime],
    ['00080050', 'SH', study.accession],
    ['00080060', 'CS', series.modality],
    ['00080070', 'LO', 'INFINITT Healthcare (demo data)'],
    ['00080080', 'LO', study.institution],
    ['00080090', 'PN', study.referring],
    ['00081030', 'LO', study.description],
    ['0008103e', 'LO', series.description],
    ['00100010', 'PN', study.patientName],
    ['00100020', 'LO', study.patientId],
    ['00100030', 'DA', study.birthDate],
    ['00100040', 'CS', study.sex],
    ['0020000d', 'UI', study.studyInstanceUid],
    ['0020000e', 'UI', series.seriesInstanceUid],
    ['00200010', 'SH', study.accession],
    ['00200011', 'IS', String(series.seriesNumber)],
    ['00200013', 'IS', String(instance.instanceNumber)],
    ['00200032', 'DS', imagePosition.map((v) => v.toFixed(2))],
    ['00200037', 'DS', ['1', '0', '0', '0', '1', '0']],
    ['00200052', 'UI', series.frameOfReferenceUid],
    ['00280002', 'US', 1],
    ['00280004', 'CS', 'MONOCHROME2'],
    ['00280008', 'IS', '1'],
    ['00280010', 'US', instance.rows],
    ['00280011', 'US', instance.cols],
    ['00280030', 'DS', ['0.85', '0.85']],
    ['00280100', 'US', 8],
    ['00280101', 'US', 8],
    ['00280102', 'US', 7],
    ['00280103', 'US', 0],
    ['00281050', 'DS', String(instance.windowCenter)],
    ['00281051', 'DS', String(instance.windowWidth)],
    ['00281052', 'DS', '0'],
    ['00281053', 'DS', '1'],
    ['7fe00010', 'OW', pixels],
  ];
  return buildDicom(elements, { sopInstanceUid: instance.sopInstanceUid });
}

// ---------------------------------------------------------------------------
// DICOM JSON helpers
// ---------------------------------------------------------------------------

const asTag = (vr, value, extra = {}) => ({ vr, Value: Array.isArray(value) ? value : [value], ...extra });
const asPn = (value) => ({ vr: 'PN', Value: [{ Alphabetic: value }] });
const asNumbers = (vr, values) => ({ vr, Value: values.map((v) => String(v)) });

function studyJson(study) {
  const instanceCount = study.series.reduce((sum, s) => sum + s.instances.length, 0);
  const modalities = [...new Set(study.series.map((s) => s.modality))];
  return {
    '00080020': asTag('DA', study.studyDate),
    '00080030': asTag('TM', study.studyTime),
    '00080050': asTag('SH', study.accession),
    '00080061': asTag('CS', modalities),
    '00080090': asPn(study.referring),
    '00081030': asTag('LO', study.description),
    '00100010': asPn(study.patientName),
    '00100020': asTag('LO', study.patientId),
    '00100030': asTag('DA', study.birthDate),
    '00100040': asTag('CS', study.sex),
    '0020000D': asTag('UI', study.studyInstanceUid),
    '00201208': asTag('IS', String(instanceCount)),
    '00201209': asTag('IS', String(study.series.length)),
  };
}

function seriesJson(series) {
  return {
    '00080060': asTag('CS', series.modality),
    '0008103E': asTag('LO', series.description),
    '00180015': asTag('CS', series.bodyPart),
    '0020000D': asTag('UI', series.study.studyInstanceUid),
    '0020000E': asTag('UI', series.seriesInstanceUid),
    '00200011': asTag('IS', String(series.seriesNumber)),
    '00201206': asTag('IS', String(series.instances.length)),
  };
}

function instanceJson(instance) {
  return {
    '00080016': asTag('UI', instance.sopClassUid),
    '00080018': asTag('UI', instance.sopInstanceUid),
    '00080060': asTag('CS', instance.series.modality),
    '0020000D': asTag('UI', instance.study.studyInstanceUid),
    '0020000E': asTag('UI', instance.series.seriesInstanceUid),
    '00200013': asTag('IS', String(instance.instanceNumber)),
    '00280008': asTag('IS', '1'),
    '00280010': asTag('US', String(instance.rows)),
    '00280011': asTag('US', String(instance.cols)),
  };
}

function instanceMetadata(instance) {
  const { series, study } = instance;
  return {
    ...instanceJson(instance),
    '00080020': asTag('DA', study.studyDate),
    '00080030': asTag('TM', study.studyTime),
    '00080050': asTag('SH', study.accession),
    '00081030': asTag('LO', study.description),
    '0008103E': asTag('LO', series.description),
    '00100010': asPn(study.patientName),
    '00100020': asTag('LO', study.patientId),
    '00200032': asNumbers('DS', [0, 0, (instance.instanceNumber - 1) * 2.5]),
    '00200037': asNumbers('DS', [1, 0, 0, 0, 1, 0]),
    '00200052': asTag('UI', series.frameOfReferenceUid),
    '00280002': asTag('US', '1'),
    '00280004': asTag('CS', 'MONOCHROME2'),
    '00280030': asNumbers('DS', [0.85, 0.85]),
    '00280100': asTag('US', '8'),
    '00280101': asTag('US', '8'),
    '00280102': asTag('US', '7'),
    '00280103': asTag('US', '0'),
    '00281050': asTag('DS', String(instance.windowCenter)),
    '00281051': asTag('DS', String(instance.windowWidth)),
    '00281052': asTag('DS', '0'),
    '00281053': asTag('DS', '1'),
  };
}

function dcmJson(res) {
  res.writeHead(200, {
    'Content-Type': 'application/dicom+json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end('[]');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/dicom+json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function matchWildcard(value, pattern) {
  if (!pattern) return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, (c) => `\\${c}`)
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  const regex = new RegExp(`^${escaped}$`, 'i');
  return regex.test(value || '');
}

function matchDate(studyDate, spec) {
  if (!spec) return true;
  for (const part of spec.split(',')) {
    if (!part) continue;
    if (part.includes('-')) {
      const [from, to] = part.split('-');
      if (from && studyDate < from) continue;
      if (to && studyDate > to) continue;
      return true;
    }
    if (studyDate === part) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// HTTP routing
// ---------------------------------------------------------------------------

const MOCK_PREFIXES = ['/dicomweb', '/wado-rs', '/qido-rs', '/stow-rs'];

function stripPrefix(pathname) {
  for (const prefix of MOCK_PREFIXES) {
    if (pathname === prefix) return '/';
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  }
  return pathname;
}

function findInstance(studyUid, seriesUid, instanceUid) {
  for (const study of studies) {
    if (study.studyInstanceUid !== studyUid) continue;
    for (const series of study.series) {
      if (series.seriesInstanceUid !== seriesUid) continue;
      const instance = series.instances.find((i) => i.sopInstanceUid === instanceUid);
      if (instance) return { study, series, instance };
    }
  }
  return null;
}

function findSeries(studyUid, seriesUid) {
  const study = studies.find((s) => s.studyInstanceUid === studyUid);
  if (!study) return null;
  const series = study.series.find((s) => s.seriesInstanceUid === seriesUid);
  return series ? { study, series } : null;
}

export function createMockServer({ quiet = false } = {}) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = stripPrefix(url.pathname);
    const params = url.searchParams;

    if (!quiet) console.log(`[demo-pacs] ${req.method} ${url.pathname}${url.search}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': '*',
      });
      res.end();
      return;
    }

    try {
      if (req.method === 'POST' && /^\/studies\/?$/.test(path)) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const received = instancesFromStow(body, req.headers['content-type']);
        let stored = 0;
        let handled = 0;
        for (const dcm of received) {
          const { tags } = dcm;
          let study = studies.find((s) => s.studyInstanceUid === tags['0020000d']);
          if (!study) {
            study = {
              studyInstanceUid: tags['0020000d'] || nextUid('study'),
              patientName: tags['00100010'] || 'UNKNOWN',
              patientId: tags['00100020'] || '',
              birthDate: tags['00100030'] || '',
              sex: tags['00100040'] || '',
              studyDate: tags['00080020'] || '',
              studyTime: tags['00080030'] || '',
              accession: tags['00080050'] || '',
              description: tags['00081030'] || 'RECEIVED VIA STOW-RS',
              referring: tags['00080090'] || '',
              institution: tags['00080080'] || 'RECEIVED',
              series: [],
            };
            studies.unshift(study);
          }
          let series = study.series.find((s) => s.seriesInstanceUid === tags['0020000e']);
          if (!series) {
            series = {
              seriesInstanceUid: tags['0020000e'] || nextUid('series'),
              seriesNumber: Number(tags['00200011'] || study.series.length + 1),
              modality: tags['00080060'] || 'OT',
              description: tags['0008103e'] || 'RECEIVED',
              bodyPart: '',
              kind: 'received',
              rows: Number(tags['00280010'] || 256),
              cols: Number(tags['00280011'] || 256),
              windowCenter: Number((tags['00281050'] || '128').split('\\')[0]),
              windowWidth: Number((tags['00281051'] || '256').split('\\')[0]),
              count: 0,
              seed: 1,
              instances: [],
              study,
            };
            study.series.push(series);
          }
          handled += 1;
          if (series.instances.some((i) => i.sopInstanceUid === tags['00080018'])) continue; // already stored
          series.instances.push({
            sopInstanceUid: tags['00080018'] || nextUid('instance'),
            sopClassUid: tags['00080016'] || SOP_CLASS.SC,
            instanceNumber: Number(tags['00200013'] || series.instances.length + 1),
            rows: Number(tags['00280010'] || 256),
            cols: Number(tags['00280011'] || 256),
            windowCenter: Number((tags['00281050'] || '128').split('\\')[0]),
            windowWidth: Number((tags['00281051'] || '256').split('\\')[0]),
            storedDataset: {
              buffer: dcm.buffer,
              pixelDataOffset: dcm.pixelDataOffset,
              tags,
            },
            series,
            study,
          });
          series.count = series.instances.length;
          stored += 1;
        }
        const warnings = received.length - stored;
        sendJson(res, handled > 0 ? 200 : 409, {
          '00081190': asTag('UR', `${url.origin}/dicomweb`),
          '00081199': {
            vr: 'SQ',
            Value: received
              .filter((dcm) => dcm.tags['00080018'])
              .map((dcm) => ({
                '00081150': asTag('UI', dcm.tags['00080016'] || SOP_CLASS.SC),
                '00081155': asTag('UI', dcm.tags['00080018']),
              })),
          },
          ...(warnings > 0 ? { '00081198': { vr: 'SQ', Value: [] } } : {}),
        });
        return;
      }

      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }

      if (path === '/' || path === '') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(
          [
            'INF Web Viewer — demo DICOMweb server',
            '',
            'GET  /dicomweb/studies',
            'GET  /dicomweb/studies/{study}/series',
            'GET  /dicomweb/studies/{study}/series/{series}/instances',
            'GET  /dicomweb/studies/{study}/series/{series}/instances/{instance}',
            'GET  /dicomweb/studies/{study}/series/{series}/instances/{instance}/frames/1',
            'GET  /dicomweb/studies/{study}/series/{series}/instances/{instance}/rendered',
            'POST /dicomweb/studies   (STOW-RS)',
          ].join('\n'),
        );
        return;
      }

      // QIDO-RS studies
      if (/^\/studies\/?$/.test(path)) {
        let matches = studies.slice();

        const patientName = params.get('PatientName');
        const patientId = params.get('PatientID');
        const studyDate = params.get('StudyDate');
        const accession = params.get('AccessionNumber');
        const modality = params.get('ModalitiesInStudy');
        const studyUid = params.get('StudyInstanceUID');
        const description = params.get('StudyDescription');

        matches = matches.filter((study) => {
          if (studyUid && study.studyInstanceUid !== studyUid) return false;
          if (patientName && !matchWildcard(study.patientName, patientName)) return false;
          if (patientId && !matchWildcard(study.patientId, patientId)) return false;
          if (accession && !matchWildcard(study.accession, accession)) return false;
          if (description && !matchWildcard(study.description, description)) return false;
          if (modality && !study.series.some((s) => matchWildcard(s.modality, modality))) return false;
          if (!matchDate(study.studyDate, studyDate)) return false;
          return true;
        });

        matches.sort((a, b) => (a.studyDate < b.studyDate ? 1 : -1));
        const offset = Number(params.get('offset') || 0);
        const limit = Number(params.get('limit') || 100);
        sendJson(res, 200, matches.slice(offset, offset + limit).map(studyJson));
        return;
      }

      let match = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)\/frames\/([^/]+)$/.exec(path);
      if (match) {
        const [, studyUid, seriesUid, instanceUid] = match;
        const found = findInstance(studyUid, seriesUid, instanceUid);
        if (!found) {
          sendJson(res, 404, { error: 'Instance not found' });
          return;
        }
        const { instance, series } = found;
        const pixels = instance.storedDataset
          ? instance.storedDataset.buffer.subarray(
              instance.storedDataset.pixelDataOffset,
              instance.storedDataset.pixelDataOffset + instance.rows * instance.cols,
            )
          : seriesPixels(series, instance.instanceNumber - 1);
        const boundary = `demo-${Date.now().toString(16)}`;
        const head = Buffer.from(
          `--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${pixels.length}\r\n\r\n`,
          'latin1',
        );
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1');
        const body = Buffer.concat([head, pixels, tail]);
        res.writeHead(200, {
          'Content-Type': `multipart/related; type="application/octet-stream"; boundary=${boundary}; transfer-syntax=1.2.840.10008.1.2.1`,
          'Content-Length': body.length,
        });
        res.end(body);
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/rendered$/.exec(path);
      if (match) {
        const found = findSeries(match[1], match[2]);
        if (!found || found.series.instances.length === 0) {
          sendJson(res, 404, { error: 'Series not found' });
          return;
        }
        const first = found.series.instances[0];
        const pixels = seriesPixels(found.series, first.instanceNumber - 1);
        const small = downscale(first.cols, first.rows, pixels, 220);
        const png = encodePngGrey(small.width, small.height, small.pixels);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': png.length,
          'Cache-Control': 'public, max-age=300',
        });
        res.end(png);
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)\/rendered$/.exec(path);
      if (match) {
        const found = findInstance(match[1], match[2], match[3]);
        if (!found) {
          sendJson(res, 404, { error: 'Instance not found' });
          return;
        }
        const { series, instance } = found;
        const pixels = seriesPixels(series, instance.instanceNumber - 1);
        const small = downscale(instance.cols, instance.rows, pixels, 220);
        const png = encodePngGrey(small.width, small.height, small.pixels);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': png.length,
          'Cache-Control': 'public, max-age=300',
        });
        res.end(png);
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)\/metadata$/.exec(path);
      if (match) {
        const found = findInstance(match[1], match[2], match[3]);
        if (!found) {
          sendJson(res, 404, { error: 'Instance not found' });
          return;
        }
        sendJson(res, 200, [instanceMetadata(found.instance)]);
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances\/([^/]+)$/.exec(path);
      if (match) {
        const found = findInstance(match[1], match[2], match[3]);
        if (!found) {
          sendJson(res, 404, { error: 'Instance not found' });
          return;
        }
        const buffer = found.instance.storedDataset
          ? found.instance.storedDataset.buffer
          : buildInstance(found.instance);
        if (/multipart\/related/i.test(req.headers.accept || '')) {
          const { body, boundary } = buildMultipartDicom(buffer);
          res.writeHead(200, {
            'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}`,
            'Content-Length': body.length,
          });
          res.end(body);
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/dicom',
            'Content-Length': buffer.length,
          });
          res.end(buffer);
        }
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/instances$/.exec(path);
      if (match) {
        const found = findSeries(match[1], match[2]);
        if (!found) {
          sendJson(res, 404, { error: 'Series not found' });
          return;
        }
        sendJson(res, 200, found.series.instances.map(instanceJson));
        return;
      }

      match = /^\/studies\/([^/]+)\/series\/([^/]+)\/metadata$/.exec(path);
      if (match) {
        const found = findSeries(match[1], match[2]);
        if (!found) {
          sendJson(res, 404, { error: 'Series not found' });
          return;
        }
        sendJson(res, 200, found.series.instances.map(instanceMetadata));
        return;
      }

      match = /^\/studies\/([^/]+)\/series$/.exec(path);
      if (match) {
        const study = studies.find((s) => s.studyInstanceUid === match[1]);
        if (!study) {
          sendJson(res, 404, { error: 'Study not found' });
          return;
        }
        sendJson(res, 200, study.series.map(seriesJson));
        return;
      }

      match = /^\/studies\/([^/]+)\/metadata$/.exec(path);
      if (match) {
        const study = studies.find((s) => s.studyInstanceUid === match[1]);
        if (!study) {
          sendJson(res, 404, { error: 'Study not found' });
          return;
        }
        sendJson(res, 200, study.series.flatMap((s) => s.instances.map(instanceMetadata)));
        return;
      }

      match = /^\/studies\/([^/]+)$/.exec(path);
      if (match) {
        const study = studies.find((s) => s.studyInstanceUid === match[1]);
        if (!study) {
          sendJson(res, 404, { error: 'Study not found' });
          return;
        }
        sendJson(res, 200, [studyJson(study)]);
        return;
      }

      sendJson(res, 404, { error: `No route for ${req.method} ${path}` });
    } catch (error) {
      console.error('[demo-pacs] error', error);
      if (!res.headersSent) sendJson(res, 500, { error: error.message });
      else res.end();
    }
  });
}

function buildMultipartDicom(buffer) {
  const boundary = `demo-${Date.now().toString(16)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/dicom\r\nContent-Length: ${buffer.length}\r\n\r\n`,
    'latin1',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1');
  return { body: Buffer.concat([head, buffer, tail]), boundary };
}

export const demoStudyCount = studies.length;

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.MOCK_PORT || 8042);
  const server = createMockServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`[demo-pacs] demo DICOMweb server listening on http://0.0.0.0:${port}/dicomweb`);
    console.log(`[demo-pacs] ${studies.length} demo studies, ${studies.reduce((n, s) => n + s.series.reduce((m, x) => m + x.instances.length, 0), 0)} instances`);
  });
}
