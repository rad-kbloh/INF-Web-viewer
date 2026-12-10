/**
 * DICOMweb client used by the gateway.
 *
 * QIDO-RS  – search (replaces C-FIND)
 * WADO-RS  – retrieve (replaces C-GET / C-MOVE)
 * STOW-RS  – store   (replaces C-STORE)
 *
 * No AE Title, no association, no destination registration: just HTTPS.
 */
import { requestBuffer, parseMultipart, headerValue, withQuery, buildMultipart } from './dicomweb-http.js';
import { authHeaders, resolvedRoots } from './config.js';

const QIDO_HEADERS = { Accept: 'application/dicom+json' };
const INCLUDED_FIELDS = [
  '00081030', // StudyDescription
  '00080061', // ModalitiesInStudy
  '00080090', // ReferringPhysicianName
  '00100030', // PatientBirthDate
  '00100040', // PatientSex
  '00201208', // NumberOfStudyRelatedInstances
  '00201209', // NumberOfStudyRelatedSeries
  '00200010', // StudyID
].join(',');

function headersFor(config, extra = {}) {
  return { ...authHeaders(config), ...extra };
}

function encodeUid(uid) {
  return encodeURIComponent(String(uid || '').trim());
}

function getAttr(item, tag) {
  if (!item) return undefined;
  const entry = item[tag] ?? item[tag.toUpperCase()] ?? item[tag.toLowerCase()];
  if (!entry) return undefined;
  const { Value } = entry;
  if (!Array.isArray(Value) || Value.length === 0) return undefined;
  return Value[0];
}

function attrString(item, tag) {
  const value = getAttr(item, tag);
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    return value.Alphabetic ?? value.Ideographic ?? value.Phonetic ?? '';
  }
  return String(value);
}

function attrNumber(item, tag) {
  const raw = attrString(item, tag);
  if (!raw) return 0;
  const number = Number(String(raw).split('\\')[0]);
  return Number.isFinite(number) ? number : 0;
}

function attrList(item, tag) {
  const entry = item?.[tag];
  if (!entry || !Array.isArray(entry.Value)) return [];
  return entry.Value.map((value) => (typeof value === 'object' ? value.Alphabetic ?? '' : String(value)));
}

export function normalizeStudy(item = {}) {
  const modalities = attrList(item, '00080061');
  return {
    studyInstanceUID: attrString(item, '0020000D'),
    patientName: attrString(item, '00100010') || '(no name)',
    patientId: attrString(item, '00100020'),
    birthDate: attrString(item, '00100030'),
    sex: attrString(item, '00100040'),
    studyDate: attrString(item, '00080020'),
    studyTime: attrString(item, '00080030'),
    accessionNumber: attrString(item, '00080050'),
    studyId: attrString(item, '00200010'),
    description: attrString(item, '00081030'),
    referringPhysician: attrString(item, '00080090'),
    modalities,
    seriesCount: attrNumber(item, '00201209'),
    instanceCount: attrNumber(item, '00201208'),
  };
}

export function normalizeSeries(item = {}) {
  return {
    seriesInstanceUID: attrString(item, '0020000E'),
    studyInstanceUID: attrString(item, '0020000D'),
    seriesNumber: attrNumber(item, '00200011'),
    modality: attrString(item, '00080060'),
    description: attrString(item, '0008103E'),
    bodyPart: attrString(item, '00180015'),
    instanceCount: attrNumber(item, '00201206'),
  };
}

export function normalizeInstance(item = {}) {
  return {
    sopInstanceUID: attrString(item, '00080018'),
    seriesInstanceUID: attrString(item, '0020000E'),
    studyInstanceUID: attrString(item, '0020000D'),
    sopClassUID: attrString(item, '00080016'),
    instanceNumber: attrNumber(item, '00200013'),
    rows: attrNumber(item, '00280010'),
    columns: attrNumber(item, '00280011'),
    numberOfFrames: attrNumber(item, '00280008') || 1,
  };
}

function qidoError(status, body) {
  const text = body ? body.toString('utf8').slice(0, 400) : '';
  const error = new Error(`DICOMweb responded ${status}${text ? `: ${text}` : ''}`);
  error.status = status === 401 || status === 403 ? status : 502;
  error.upstreamStatus = status;
  return error;
}

export async function searchStudies(config, filters = {}) {
  const roots = resolvedRoots(config);
  if (!roots.qido) throw Object.assign(new Error('No QIDO-RS URL configured'), { status: 400 });

  const params = {
    limit: filters.limit || 50,
    offset: filters.offset || 0,
    includefield: INCLUDED_FIELDS,
  };
  if (filters.patientName) params.PatientName = filters.patientName;
  if (filters.patientId) params.PatientID = filters.patientId;
  if (filters.accessionNumber) params.AccessionNumber = filters.accessionNumber;
  if (filters.studyDescription) params.StudyDescription = filters.studyDescription;
  if (filters.studyInstanceUID) params.StudyInstanceUID = filters.studyInstanceUID;
  if (filters.modality) params.ModalitiesInStudy = filters.modality;
  if (filters.fuzzy) params.fuzzymatching = 'true';

  const dateRange = buildDateRange(filters);
  if (dateRange) params.StudyDate = dateRange;

  const url = withQuery(`${roots.qido}/studies`, params);
  const started = Date.now();
  const response = await requestBuffer(url, {
    headers: headersFor(config, QIDO_HEADERS),
    insecure: config.tlsInsecure,
    timeout: filters.timeout || 45000,
  });

  if (response.status !== 200) throw qidoError(response.status, response.body);

  let parsed;
  try {
    parsed = JSON.parse(response.body.toString('utf8') || '[]');
  } catch {
    throw Object.assign(new Error('QIDO-RS did not return DICOM JSON'), { status: 502 });
  }
  const results = Array.isArray(parsed) ? parsed.map(normalizeStudy) : [];
  return { results, elapsedMs: Date.now() - started, url };
}

function buildDateRange(filters) {
  if (filters.studyDate) return filters.studyDate;
  const from = (filters.dateFrom || '').replaceAll('-', '');
  const to = (filters.dateTo || '').replaceAll('-', '');
  if (!from && !to) return undefined;
  if (from && to) return from === to ? from : `${from}-${to}`;
  if (from) return `${from}-`;
  return `-${to}`;
}

async function qidoList(config, url, normalize) {
  const response = await requestBuffer(url, {
    headers: headersFor(config, QIDO_HEADERS),
    insecure: config.tlsInsecure,
    timeout: 45000,
  });
  if (response.status !== 200) throw qidoError(response.status, response.body);
  let parsed;
  try {
    parsed = JSON.parse(response.body.toString('utf8') || '[]');
  } catch {
    throw Object.assign(new Error('QIDO-RS did not return DICOM JSON'), { status: 502 });
  }
  return Array.isArray(parsed) ? parsed.map(normalize) : [];
}

export async function searchSeries(config, studyInstanceUID) {
  const roots = resolvedRoots(config);
  const url = `${roots.qido}/studies/${encodeUid(studyInstanceUID)}/series?includefield=0008103E,00180015,00201206`;
  const series = await qidoList(config, url, normalizeSeries);
  return series.sort((a, b) => a.seriesNumber - b.seriesNumber);
}

export async function searchInstances(config, studyInstanceUID, seriesInstanceUID) {
  const roots = resolvedRoots(config);
  const url = `${roots.qido}/studies/${encodeUid(studyInstanceUID)}/series/${encodeUid(seriesInstanceUID)}/instances`;
  const instances = await qidoList(config, url, normalizeInstance);
  return instances.sort((a, b) => a.instanceNumber - b.instanceNumber);
}

/**
 * Retrieve one instance as a Part 10 byte stream, unwrapping the
 * multipart/related envelope that WADO-RS uses.
 */
export async function retrieveInstance(config, { studyInstanceUID, seriesInstanceUID, sopInstanceUID }) {
  const roots = resolvedRoots(config);
  if (!roots.wado) throw Object.assign(new Error('No WADO-RS URL configured'), { status: 400 });
  const url = `${roots.wado}/studies/${encodeUid(studyInstanceUID)}/series/${encodeUid(seriesInstanceUID)}/instances/${encodeUid(sopInstanceUID)}`;

  const attempts = [
    'multipart/related; type="application/dicom"; transfer-syntax=*',
    'multipart/related; type="application/dicom"',
    'application/dicom',
  ];

  let last;
  for (const accept of attempts) {
    const response = await requestBuffer(url, {
      headers: headersFor(config, { Accept: accept }),
      insecure: config.tlsInsecure,
      timeout: 120000,
    });
    last = response;
    if (response.status === 200) {
      const contentType = headerValue(response.headers, 'content-type') || '';
      let body = response.body;
      if (/multipart\/related/i.test(contentType)) {
        const parts = parseMultipart(body, contentType);
        const dicomPart = parts.find((part) => /application\/dicom/i.test(part.contentType || '')) || parts[0];
        if (!dicomPart) {
          throw Object.assign(new Error('WADO-RS returned an empty multipart response'), { status: 502 });
        }
        body = dicomPart.body;
      }
      if (body.length < 132 || body.toString('latin1', 128, 132) !== 'DICM') {
        throw Object.assign(new Error('WADO-RS did not return a DICOM Part 10 stream'), { status: 502 });
      }
      return { body, contentType: 'application/dicom' };
    }
    if (![406, 415, 400].includes(response.status)) break;
  }

  throw qidoError(last?.status || 502, last?.body);
}

/** WADO-RS rendered (JPEG/PNG) – used for thumbnails. */
export async function retrieveRendered(config, { studyInstanceUID, seriesInstanceUID, sopInstanceUID }) {
  const roots = resolvedRoots(config);
  if (!roots.wado) throw Object.assign(new Error('No WADO-RS URL configured'), { status: 400 });
  const url = `${roots.wado}/studies/${encodeUid(studyInstanceUID)}/series/${encodeUid(seriesInstanceUID)}/instances/${encodeUid(sopInstanceUID)}/rendered`;
  const response = await requestBuffer(url, {
    headers: headersFor(config, { Accept: 'image/jpeg, image/png;q=0.9, image/*;q=0.8, */*;q=0.5' }),
    insecure: config.tlsInsecure,
    timeout: 60000,
  });
  if (response.status !== 200) throw qidoError(response.status, response.body);
  const contentType = headerValue(response.headers, 'content-type') || 'image/jpeg';
  let body = response.body;
  if (/multipart\/related/i.test(contentType)) {
    const parts = parseMultipart(body, contentType);
    body = parts[0]?.body ?? body;
  }
  return { body, contentType };
}

/** WADO-RS rendered at series level (first frame of the series). */
export async function retrieveRenderedSeries(config, studyInstanceUID, seriesInstanceUID) {
  const roots = resolvedRoots(config);
  if (!roots.wado) throw Object.assign(new Error('No WADO-RS URL configured'), { status: 400 });
  const url = `${roots.wado}/studies/${encodeUid(studyInstanceUID)}/series/${encodeUid(seriesInstanceUID)}/rendered`;
  const response = await requestBuffer(url, {
    headers: headersFor(config, { Accept: 'image/jpeg, image/png;q=0.9, image/*;q=0.8, */*;q=0.5' }),
    insecure: config.tlsInsecure,
    timeout: 60000,
  });
  if (response.status !== 200) throw qidoError(response.status, response.body);
  const contentType = headerValue(response.headers, 'content-type') || 'image/jpeg';
  let body = response.body;
  if (/multipart\/related/i.test(contentType)) {
    body = parseMultipart(body, contentType)[0]?.body ?? body;
  }
  return { body, contentType };
}

/**
 * Best-effort thumbnail: instance rendered → series rendered → first instance
 * of the first series. Servers differ in which of these they implement.
 */
export async function retrieveThumbnail(config, { studyInstanceUID, seriesInstanceUID, sopInstanceUID }) {
  if (sopInstanceUID) {
    return retrieveRendered(config, { studyInstanceUID, seriesInstanceUID, sopInstanceUID });
  }
  if (seriesInstanceUID) {
    try {
      return await retrieveRenderedSeries(config, studyInstanceUID, seriesInstanceUID);
    } catch (error) {
      const instances = await searchInstances(config, studyInstanceUID, seriesInstanceUID);
      if (!instances[0]) throw error;
      return retrieveRendered(config, instances[0]);
    }
  }
  const series = await searchSeries(config, studyInstanceUID);
  let lastError;
  for (const item of series) {
    try {
      return await retrieveThumbnail(config, {
        studyInstanceUID,
        seriesInstanceUID: item.seriesInstanceUID,
      });
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || Object.assign(new Error('No series found for this study'), { status: 404 });
}

/** STOW-RS: push instances (Part 10 buffers) to the PACS. */
export async function stowInstances(config, buffers) {
  const roots = resolvedRoots(config);
  if (!roots.stow) throw Object.assign(new Error('No STOW-RS URL configured'), { status: 400 });
  if (!buffers.length) throw Object.assign(new Error('No instances to send'), { status: 400 });

  const { body, boundary } = buildMultipart(
    buffers.map((buffer) => ({ contentType: 'application/dicom', body: buffer })),
  );

  const response = await requestBuffer(`${roots.stow}/studies`, {
    method: 'POST',
    headers: headersFor(config, {
      'Content-Type': `multipart/related; type="application/dicom"; boundary=${boundary}`,
      Accept: 'application/dicom+json',
      'Content-Length': String(body.length),
    }),
    body,
    insecure: config.tlsInsecure,
    timeout: 180000,
  });

  let parsed = null;
  try {
    parsed = JSON.parse(response.body.toString('utf8'));
  } catch {
    parsed = null;
  }

  return {
    status: response.status,
    ok: response.status === 200 || response.status === 202,
    partial: response.status === 202 || response.status === 409,
    response: parsed,
    text: parsed ? undefined : response.body.toString('utf8').slice(0, 600),
  };
}
