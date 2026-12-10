/**
 * Very small DICOM Part 10 reader: enough to pull the identifying attributes
 * out of an instance (used by the demo STOW-RS endpoint and the tests).
 * Explicit VR little endian datasets only – compressed pixel data is skipped.
 */
const LONG_VRS = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN', 'OD', 'OL', 'OV', 'UC', 'UR']);

const TEXT_VRS = new Set(['AE', 'AS', 'CS', 'DA', 'DS', 'DT', 'IS', 'LO', 'LT', 'PN', 'SH', 'ST', 'TM', 'UI', 'UT']);

function decodeText(buf, vr) {
  let text = buf.toString('latin1');
  if (vr === 'UI') text = text.replace(/\u0000+$/, '');
  else text = text.replace(/[ \u0000]+$/, '');
  return text;
}

export function parseDicom(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 132) {
    throw new Error('Not a DICOM Part 10 file (too short)');
  }
  if (buffer.toString('latin1', 128, 132) !== 'DICM') {
    throw new Error('Not a DICOM Part 10 file (missing DICM prefix)');
  }

  const tags = {};
  let offset = 132;
  let transferSyntaxUid = null;
  let pixelDataOffset = -1;
  let inMeta = true;
  let implicit = false;

  while (offset + 8 <= buffer.length) {
    const group = buffer.readUInt16LE(offset);
    const element = buffer.readUInt16LE(offset + 2);
    const tag = `${group.toString(16).padStart(4, '0')}${element.toString(16).padStart(4, '0')}`;

    if (group === 0x0002 && inMeta) {
      // File meta group is always explicit VR little endian.
      const vr = buffer.toString('latin1', offset + 4, offset + 6);
      let length;
      let headerLength;
      if (LONG_VRS.has(vr)) {
        length = buffer.readUInt32LE(offset + 8);
        headerLength = 12;
      } else {
        length = buffer.readUInt16LE(offset + 6);
        headerLength = 8;
      }
      const value = buffer.subarray(offset + headerLength, offset + headerLength + length);
      if (tag === '00020010') transferSyntaxUid = decodeText(value, 'UI');
      offset += headerLength + length;
      continue;
    }

    if (inMeta) {
      inMeta = false;
      implicit = transferSyntaxUid === '1.2.840.10008.1.2';
    }

    let vr = null;
    let length;
    let headerLength;
    if (implicit) {
      length = buffer.readUInt32LE(offset + 4);
      headerLength = 8;
    } else {
      vr = buffer.toString('latin1', offset + 4, offset + 6);
      if (LONG_VRS.has(vr)) {
        length = buffer.readUInt32LE(offset + 8);
        headerLength = 12;
      } else {
        length = buffer.readUInt16LE(offset + 6);
        headerLength = 8;
      }
    }

    if (length === 0xffffffff) break; // undefined length (sequence / encapsulated)

    const valueStart = offset + headerLength;
    const valueEnd = Math.min(buffer.length, valueStart + length);
    if (tag === '7fe00010') {
      pixelDataOffset = valueStart;
      break;
    }
    if (vr && TEXT_VRS.has(vr)) {
      tags[tag] = decodeText(buffer.subarray(valueStart, valueEnd), vr);
    } else if (!vr && !implicit) {
      tags[tag] = null;
    }
    offset = valueEnd;
  }

  return { transferSyntaxUid, tags, pixelDataOffset };
}

export const TAG = {
  patientName: '00100010',
  patientId: '00100020',
  patientBirthDate: '00100030',
  patientSex: '00100040',
  studyDate: '00080020',
  studyTime: '00080030',
  accessionNumber: '00080050',
  modality: '00080060',
  studyDescription: '00081030',
  seriesDescription: '0008103e',
  referringPhysician: '00080090',
  sopClassUid: '00080016',
  sopInstanceUid: '00080018',
  studyInstanceUid: '0020000d',
  seriesInstanceUid: '0020000e',
  seriesNumber: '00200011',
  instanceNumber: '00200013',
  numberOfFrames: '00280008',
  rows: '00280010',
  columns: '00280011',
};

export function instancesFromStow(buffer, contentType) {
  const boundaryMatch = /boundary="?([^";]+)"?/i.exec(contentType || '');
  if (!boundaryMatch) return [];
  const boundary = boundaryMatch[1];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const out = [];
  let cursor = buffer.indexOf(delimiter);
  while (cursor !== -1) {
    let start = cursor + delimiter.length;
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    const next = buffer.indexOf(delimiter, start);
    if (next === -1) break;
    let end = next;
    if (buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2;
    const part = buffer.subarray(start, end);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) break;
    const headers = part.subarray(0, headerEnd).toString('latin1');
    if (/content-type:\s*application\/dicom/i.test(headers)) {
      try {
        out.push(parseDicom(part.subarray(headerEnd + 4)));
      } catch {
        // ignore non-Part-10 parts
      }
    }
    cursor = next;
  }
  return out;
}
