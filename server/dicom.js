/**
 * Minimal DICOM Part 10 writer + tiny PNG encoder.
 *
 * Used by the bundled demo DICOMweb server so the viewer can be exercised
 * without a hospital PACS. Nothing here is used against a real INFINITT
 * server: real studies arrive as DICOMweb responses.
 */
import zlib from 'node:zlib';

const LONG_VRS = new Set(['OB', 'OW', 'OF', 'SQ', 'UT', 'UN', 'OD', 'OL', 'OV', 'UC', 'UR']);

function padValue(vr, value) {
  if (Buffer.isBuffer(value)) {
    if (value.length % 2 === 0) return value;
    return Buffer.concat([value, Buffer.from([0])]);
  }
  if (typeof value === 'number') {
    if (vr === 'US') {
      const b = Buffer.alloc(2);
      b.writeUInt16LE(value, 0);
      return b;
    }
    if (vr === 'UL') {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(value, 0);
      return b;
    }
    value = String(value);
  }
  if (Array.isArray(value)) {
    if (vr === 'US') {
      const b = Buffer.alloc(value.length * 2);
      value.forEach((v, i) => b.writeUInt16LE(Number(v), i * 2));
      return b;
    }
    if (vr === 'UL') {
      const b = Buffer.alloc(value.length * 4);
      value.forEach((v, i) => b.writeUInt32LE(Number(v), i * 4));
      return b;
    }
    value = value.join('\\');
  }
  let s = String(value);
  if (vr === 'UI') {
    if (s.length % 2 !== 0) s += '\u0000';
    return Buffer.from(s, 'latin1');
  }
  if (s.length % 2 !== 0) s += ' ';
  return Buffer.from(s, 'latin1');
}

function element(tag, vr, value) {
  const group = parseInt(tag.slice(0, 4), 16);
  const elem = parseInt(tag.slice(4, 8), 16);
  const vbuf = padValue(vr, value);
  let head;
  if (LONG_VRS.has(vr)) {
    head = Buffer.alloc(12);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(elem, 2);
    head.write(vr, 4, 'latin1');
    head.writeUInt16LE(0, 6);
    head.writeUInt32LE(vbuf.length, 8);
  } else {
    head = Buffer.alloc(8);
    head.writeUInt16LE(group, 0);
    head.writeUInt16LE(elem, 2);
    head.write(vr, 4, 'latin1');
    head.writeUInt16LE(vbuf.length, 6);
  }
  return Buffer.concat([head, vbuf]);
}

/**
 * @param {Array<[string,string,any]>} elements [[tag, vr, value], ...]
 * @param {{transferSyntax?: string}} [opts]
 */
export function buildDicom(elements, opts = {}) {
  const transferSyntax = opts.transferSyntax || '1.2.840.10008.1.2.1';
  const ds = elements.map(([tag, vr, value]) => element(tag, vr, value));
  const body = Buffer.concat(ds);

  const metaElements = [
    ['00020001', 'OB', Buffer.from([0, 1])],
    ['00020002', 'UI', '1.2.840.10008.5.1.4.1.1.7'],
    ['00020003', 'UI', opts.sopInstanceUid || '1.2.826.0.1.3680043.10.1337.1'],
    ['00020010', 'UI', transferSyntax],
    ['00020012', 'UI', '1.2.826.0.1.3680043.10.1337.99'],
    ['00020013', 'SH', 'INF-WEB-VIEWER'],
  ];
  const metaBody = Buffer.concat(metaElements.map(([t, v, val]) => element(t, v, val)));
  const groupLength = element('00020000', 'UL', metaBody.length);

  const preamble = Buffer.alloc(128);
  return Buffer.concat([preamble, Buffer.from('DICM', 'latin1'), groupLength, metaBody, body]);
}

// ---------------------------------------------------------------------------
// PNG encoding (for demo thumbnails; real PACS returns JPEG via WADO-RS)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Encode 8-bit greyscale pixels (width*height bytes) as a PNG. */
export function encodePngGrey(width, height, pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < width; x++) raw[y * stride + 1 + x] = pixels[y * width + x];
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Nearest-neighbour downscale of a greyscale image. */
export function downscale(width, height, pixels, target = 220) {
  const scale = Math.min(1, target / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(height - 1, Math.floor(y / scale));
    for (let x = 0; x < w; x++) {
      const sx = Math.min(width - 1, Math.floor(x / scale));
      out[y * w + x] = pixels[sy * width + sx];
    }
  }
  return { width: w, height: h, pixels: out };
}
