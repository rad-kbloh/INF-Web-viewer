/**
 * Tiny HTTP helpers used to talk to a DICOMweb endpoint (no external deps).
 */
import http from 'node:http';
import https from 'node:https';

export function httpRequest(urlString, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    insecure = false,
    timeout = 60000,
  } = options;

  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlString);
    } catch (error) {
      reject(new Error(`Invalid URL: ${urlString}`));
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error(`Unsupported protocol: ${url.protocol}`));
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method,
        headers,
        rejectUnauthorized: !insecure,
        // Browsers refuse self-signed certificates; this gateway is the
        // trust boundary, so allow opting out explicitly for lab PACS.
      },
      (res) => resolve(res),
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`Timed out after ${timeout}ms: ${urlString}`)));
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

export function readAll(stream, limitBytes = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        stream.destroy(new Error(`Response larger than ${limitBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

export async function requestBuffer(urlString, options = {}) {
  const res = await httpRequest(urlString, options);
  const body = await readAll(res);
  return { status: res.statusCode, headers: res.headers, body };
}

export function headerValue(headers, name) {
  if (!headers) return undefined;
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** Extract the boundary parameter from a Content-Type header. */
export function getBoundary(contentType = '') {
  const match = /boundary\s*=\s*("?)([^";]+)\1/i.exec(contentType);
  return match ? match[2].trim() : null;
}

/**
 * Split a multipart/related (or multipart/any) body into its parts.
 * Returns [{ headers, contentType, body }].
 */
export function parseMultipart(buffer, contentType = '') {
  const boundary = getBoundary(contentType);
  if (!boundary) return [];
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const parts = [];
  let cursor = buffer.indexOf(delimiter);

  while (cursor !== -1) {
    let start = cursor + delimiter.length;
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break; // closing "--"
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;

    const next = buffer.indexOf(delimiter, start);
    if (next === -1) break;

    let end = next;
    if (buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2;

    const part = buffer.subarray(start, end);
    const headerEnd = part.indexOf('\r\n\r\n');
    const rawHeaders = headerEnd === -1 ? '' : part.subarray(0, headerEnd).toString('latin1');
    const body = headerEnd === -1 ? part : part.subarray(headerEnd + 4);
    parts.push({
      headers: rawHeaders,
      contentType: /content-type:\s*([^\r\n]+)/i.exec(rawHeaders)?.[1]?.trim(),
      body,
    });
    cursor = next;
  }
  return parts;
}

/** Build a multipart/related body from [{ contentType, body }]. */
export function buildMultipart(parts, boundary = `inf-viewer-${Date.now().toString(36)}`) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Type: ${part.contentType || 'application/dicom'}\r\n\r\n`,
        'latin1',
      ),
    );
    chunks.push(part.body);
    chunks.push(Buffer.from('\r\n', 'latin1'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'));
  return { body: Buffer.concat(chunks), boundary };
}

export function withQuery(baseUrl, params = {}) {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.append(key, String(value));
  }
  return url.toString();
}

/** Normalise a base URL: strip trailing slashes. */
export function trimUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}
