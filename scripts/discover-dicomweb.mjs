#!/usr/bin/env node
/**
 * Find the DICOMweb root of a PACS by probing the paths vendors commonly use.
 *
 *   node scripts/discover-dicomweb.mjs https://pacs.hospital.org
 *   node scripts/discover-dicomweb.mjs https://pacs.hospital.org --user viewer --pass secret
 *   node scripts/discover-dicomweb.mjs https://pacs.hospital.org --bearer "$TOKEN" --insecure
 *   node scripts/discover-dicomweb.mjs https://pacs.hospital.org --path /custom/dicomweb
 *
 * Only run this against a server you administer or are authorised to test.
 * It performs read-only QIDO-RS queries (GET .../studies?limit=1).
 */
import process from 'node:process';

const CANDIDATE_PATHS = [
  '/dicomweb',
  '/dicomweb/v1',
  '/dcm4chee-arc/aets/INFINITT/rs',
  '/dcm4chee-arc/aets/DCM4CHEE/rs',
  '/dcm4chee-arc/rs',
  '/api/dicomweb',
  '/api/dicomweb/v1',
  '/v1/dicomweb',
  '/pacs/dicomweb',
  '/ihp/dicomweb',
  '/IHPServer/dicomweb',
  '/qido-rs',
  '/wado-rs',
  '/stow-rs',
  '/rs',
  '/',
];

function parseArgs(argv) {
  const options = {
    base: null,
    paths: [],
    user: process.env.PACS_USERNAME || '',
    pass: process.env.PACS_PASSWORD || '',
    bearer: process.env.PACS_TOKEN || '',
    headerName: process.env.PACS_AUTH_HEADER_NAME || '',
    headerValue: process.env.PACS_AUTH_HEADER_VALUE || '',
    insecure: false,
    timeout: 8000,
  };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--user') options.user = argv[++i];
    else if (arg === '--pass') options.pass = argv[++i];
    else if (arg === '--bearer') options.bearer = argv[++i];
    else if (arg === '--header-name') options.headerName = argv[++i];
    else if (arg === '--header-value') options.headerValue = argv[++i];
    else if (arg === '--path') options.paths.push(argv[++i]);
    else if (arg === '--timeout') options.timeout = Number(argv[++i]) * 1000;
    else if (arg === '--insecure') options.insecure = true;
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else rest.push(arg);
  }
  options.base = rest[0];
  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/discover-dicomweb.mjs <base-url> [options]

  <base-url>            https://pacs.hospital.org  (host from the INFINITT client)
  --user <name>         Basic auth username
  --pass <password>     Basic auth password
  --bearer <token>      Bearer / OAuth2 access token
  --header-name <n>     Custom auth header name (with --header-value)
  --header-value <v>
  --path <suffix>       Extra path to probe (repeatable)
  --timeout <seconds>   Per-request timeout, default 8
  --insecure            Ignore TLS certificate validation (lab only)

Environment fallbacks: PACS_USERNAME, PACS_PASSWORD, PACS_TOKEN,
PACS_AUTH_HEADER_NAME, PACS_AUTH_HEADER_VALUE.
`);
}

function authHeaders(options) {
  if (options.bearer) return { Authorization: `Bearer ${options.bearer}` };
  if (options.user) {
    return { Authorization: `Basic ${Buffer.from(`${options.user}:${options.pass}`).toString('base64')}` };
  }
  if (options.headerName) return { [options.headerName]: options.headerValue };
  return {};
}

function classify(response, body, contentType) {
  if (response.status === 401 || response.status === 403) {
    return { verdict: 'AUTH', note: 'endpoint exists, credentials rejected' };
  }
  if (response.status === 200) {
    if (/dicom\+json/i.test(contentType || '')) {
      try {
        const parsed = JSON.parse(body);
        if (Array.isArray(parsed)) {
          return { verdict: 'QIDO-RS', note: `${parsed.length} study match${parsed.length === 1 ? '' : 'es'}` };
        }
        return { verdict: 'JSON?', note: 'not a DICOM JSON array' };
      } catch {
        return { verdict: 'JSON?', note: 'unparseable body' };
      }
    }
    if (/json/i.test(contentType || '')) {
      return { verdict: 'JSON?', note: 'JSON but not application/dicom+json' };
    }
    if (/html/i.test(contentType || '')) {
      return { verdict: 'WEB UI', note: 'HTML page, not DICOMweb' };
    }
    return { verdict: 'other', note: (contentType || 'unknown type').split(';')[0] };
  }
  if (response.status === 404) return { verdict: '404', note: 'no studies resource here' };
  if (response.status === 405) return { verdict: '405', note: 'path exists, GET not allowed' };
  if (response.status === 302 || response.status === 301) return { verdict: 'redirect', note: response.url };
  return { verdict: String(response.status), note: '' };
}

async function probe(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeout);
  try {
    const response = await fetch(url, {
      headers: {
        Accept: 'application/dicom+json',
        'User-Agent': 'inf-web-viewer-discover',
        ...authHeaders(options),
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    const body = await response.text();
    const contentType = response.headers.get('content-type') || '';
    return { status: response.status, contentType, body, url: response.url, ...classify(response, body, contentType) };
  } catch (error) {
    const cause = error.cause;
    const code =
      cause?.code ||
      cause?.errors?.[0]?.code ||
      (cause?.message && cause.message !== 'fetch failed' ? cause.message : null);
    const message = error.name === 'AbortError' ? 'timeout' : code || error.message;
    return { status: 0, verdict: 'ERR', note: String(message) };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeBase(input) {
  let value = String(input || '').trim();
  if (!value) return null;
  if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return null;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const base = normalizeBase(options.base);
  if (!base) {
    printHelp();
    process.exit(1);
  }

  if (options.insecure) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    console.warn('! TLS certificate validation disabled (--insecure)\n');
  }

  const paths = [...new Set([...options.paths, ...CANDIDATE_PATHS])];
  const authMode = options.bearer
    ? 'bearer'
    : options.user
      ? `basic (${options.user})`
      : options.headerName
        ? `header ${options.headerName}`
        : 'none';

  console.log(`Probing ${base} as ${authMode}\n`);

  const hits = [];
  for (const path of paths) {
    const url = `${base}${path === '/' ? '' : path}/studies?limit=1&includefield=0020000D`;
    const result = await probe(url, options);
    const marker = result.verdict === 'QIDO-RS' ? '✔' : result.verdict === 'AUTH' ? '⚑' : ' ';
    const label = path === '/' ? '(root)' : path;
    console.log(
      `${marker} ${label.padEnd(34)} ${String(result.status || '—').padEnd(4)} ${result.verdict.padEnd(8)} ${result.note}`,
    );
    if (result.verdict === 'QIDO-RS' || result.verdict === 'AUTH') {
      hits.push({ base: `${base}${path === '/' ? '' : path}`, ...result });
    }
  }

  console.log('');
  const confirmed = hits.filter((hit) => hit.verdict === 'QIDO-RS');
  if (confirmed.length > 0) {
    for (const hit of confirmed) {
      console.log(`DICOMweb root: ${hit.base}`);
      console.log(`  QIDO-RS : ${hit.base}/studies   (${hit.note})`);
      console.log(`  WADO-RS : ${hit.base}/studies/{study}/series/{series}/instances/{instance}`);
      console.log(`  STOW-RS : POST ${hit.base}/studies`);
      console.log('');
    }
    if (confirmed.length > 1) {
      console.log(
        'Note: several prefixes answered. Some servers (and the bundled demo) accept more than one;' +
          ' use the one your PACS administrator documents — usually the shortest, e.g. /dicomweb.\n',
      );
    }
    console.log('Use it with this viewer:\n');
    console.log(`  PACS_DICOMWEB_ROOT=${confirmed[0].base} \\`);
    if (options.user) console.log(`  PACS_AUTH_TYPE=basic PACS_USERNAME=${options.user} PACS_PASSWORD='…' \\`);
    else if (options.bearer) console.log('  PACS_AUTH_TYPE=bearer PACS_TOKEN=… \\');
    console.log('  npm run dev\n');
    console.log('…or paste the URL into the viewer\'s Connection dialog.');
    process.exit(0);
  }

  if (hits.length > 0) {
    console.log('The path exists but rejected the credentials (401/403).');
    console.log('Re-run with --user/--pass or --bearer, or ask the PACS administrator for a DICOMweb service account.');
    process.exit(2);
  }

  console.log('No DICOMweb root found on the common paths.');
  console.log('Next steps:');
  console.log('  1. Confirm the host is the INFINITT *web* server (port 80/443), not the DICOM listener (104/105).');
  console.log('  2. Ask the PACS administrator for the DICOMweb / Open API endpoint and its auth method.');
  console.log('  3. If the installation only exposes DIMSE, put a DICOMweb→DIMSE proxy in front of it');
  console.log('     (see docs/CONNECTING-INFINITT.md §7).');
  process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
