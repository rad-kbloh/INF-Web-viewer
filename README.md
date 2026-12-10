# INF Web Viewer

A zero-footprint web viewer for **INFINITT PACS** that searches, retrieves and sends studies over
**DICOMweb (QIDO-RS / WADO-RS / STOW-RS)** — so there is **no AE Title to configure** anywhere:
no C-FIND, no C-MOVE/C-GET, no destination AE registration, no DICOM association.

```
Browser ──HTTP──▶ gateway (this repo) ──HTTPS/DICOMweb──▶ INFINITT PACS
                  • injects credentials          • QIDO-RS  = study search
                  • solves CORS / TLS            • WADO-RS  = images + thumbnails
                  • serves the built viewer      • STOW-RS  = send / store
```

| | Conventional DIMSE | This viewer (DICOMweb) |
| --- | --- | --- |
| Address | IP + port 104/105 | ordinary HTTPS URL |
| Identity | local & remote AE Title | HTTP auth (none / Basic / Bearer / header) |
| Query | C-FIND | `GET {root}/studies?PatientName=…` |
| Retrieve | C-GET / C-MOVE (+ destination AE) | `GET {root}/studies/{u}/series/{u}/instances` |
| Send | C-STORE association | `POST {root}/studies` (multipart) |
| Browser support | none | native |

## 1. Run it

Requirements: Node.js 20+ (tested on 22) and network access from this machine to the PACS.

```bash
npm --prefix web install     # install viewer dependencies (Vite + Cornerstone3D)
npm run dev                  # demo PACS + gateway :8080 + viewer :5173
```

Open <http://localhost:5173>. With no configuration it starts in **demo mode**: a bundled
DICOMweb server with six synthetic studies (CT, MR, CR, DX, US) is served on port 8042, so search,
image display, tools and STOW-RS can be exercised before touching the hospital PACS.

Other commands:

| Command | What it does |
| --- | --- |
| `npm run dev` | demo DICOMweb (:8042) + gateway (:8080) + Vite (:5173) |
| `npm run mock` | demo DICOMweb server only |
| `npm run dev:gateway` | gateway only (needs a configured PACS or the demo server) |
| `npm run build` | production bundle into `web/dist` |
| `npm start` | gateway serving `web/dist` on :8080 (build first) |
| `npm test` | DICOM writer/parser, multipart, QIDO/WADO/STOW integration tests |

Production-style run:

```bash
npm --prefix web install
npm run build
PACS_DICOMWEB_ROOT=https://pacs.hospital.org/dicomweb \
PACS_AUTH_TYPE=basic PACS_USERNAME=viewer PACS_PASSWORD=secret \
PORT=8080 npm start
# → http://localhost:8080
```

## 2. Point it at INFINITT

Two equivalent ways — nothing else is needed, and no AE Title exists in either.

**A. In the UI** — click **Connection**, enter the DICOMweb root, pick the authentication type,
**Test connection**, then **Save & connect**. The setting is stored in `.data/config.json`
(secrets are never sent back to the browser and are kept if the field is left blank).

**B. Environment variables** (take precedence on start):

```bash
PACS_DICOMWEB_ROOT=https://pacs.hospital.org/dicomweb   # base for QIDO/WADO/STOW
PACS_QIDO_ROOT=…      # optional per-service overrides
PACS_WADO_ROOT=…
PACS_STOW_ROOT=…
PACS_AUTH_TYPE=none|basic|bearer|header
PACS_USERNAME=…  PACS_PASSWORD=…          # basic
PACS_TOKEN=…                              # bearer / OAuth2 access token
PACS_AUTH_HEADER_NAME=X-Api-Key           # custom header
PACS_AUTH_HEADER_VALUE=…
PACS_TLS_INSECURE=1                       # self-signed lab certificate
PORT=8080  HOST=0.0.0.0
PACS_MAX_SEND_INSTANCES=250               # guard rail for STOW
```

Before you have a URL: `npm run discover -- https://pacs.hospital.org` probes the usual
DICOMweb paths (optionally with `--user/--pass`, `--bearer`, `--insecure`) and prints the working
root — see [docs/CONNECTING-INFINITT.md](docs/CONNECTING-INFINITT.md) §2 for getting the host out of
the installed INFINITT client.

Typical INFINITT DICOMweb roots look like `https://<server>/dicomweb`, `.../dcm4chee-arc/aets/INFINITT/rs`
or `.../wado-rs` / `.../qido-rs`; per-service overrides cover installations that split them.
See **[docs/CONNECTING-INFINITT.md](docs/CONNECTING-INFINITT.md)** for how to discover the right
URL, authenticate, work around self-signed certificates, and what to do if an installation exposes
only DIMSE.

## 3. What the viewer does

- **Search** — Patient name / ID, accession, modality, date range, fuzzy matching, paging
  (`limit` / `offset` forwarded to QIDO-RS).
- **Browse** — series rail with thumbnails (WADO-RS rendered), instance counts, descriptions.
- **View** — Cornerstone3D stack viewport: window/level, pan, zoom, stack scroll (wheel, arrows,
  cine), length and probe tools, invert, reset, VOI read-out, patient/study overlay.
- **Send** — STOW-RS push of the selected series or whole study; partial success (`200` / `202` /
  `409`) is reported in the toast, per-instance retrieve failures are listed in the API response.

### Gateway API

| Method & path | Upstream DICOMweb |
| --- | --- |
| `GET /api/health[?probe=1]` | connectivity + `GET {qido}/studies?limit=1` |
| `GET/POST /api/config` | read / update the connection (no secrets returned) |
| `GET /api/studies?patientName=&patientId=&accessionNumber=&modality=&dateFrom=&dateTo=&limit=&offset=` | QIDO-RS `/studies` |
| `GET /api/studies/{study}/series` | QIDO-RS `/studies/{study}/series` |
| `GET /api/studies/{study}/series/{series}/instances` | QIDO-RS `…/instances` |
| `GET /api/instance?study=&series=&instance=` | WADO-RS instance → unwrapped Part 10 stream |
| `GET /api/thumbnail?study=&series=&instance=` | WADO-RS `/rendered` (instance → series → first series) |
| `POST /api/send` `{studyInstanceUID, seriesInstanceUID?, sopInstanceUIDs?}` | WADO-RS retrieve + STOW-RS `/studies` |

Errors keep the upstream meaning: `401/403` → credentials, `502` → URL/unreachable/not DICOMweb.

## 4. How it is built

```
server/
  index.js           gateway: static viewer + /api proxy, config, send orchestration
  pacs.js            DICOMweb client (QIDO/WADO/STOW), DICOM JSON normalisation
  config.js          URL/auth configuration, env + .data/config.json, validation
  dicomweb-http.js   node:http(s) requests, multipart build/parse
  dicom-parse.js     minimal Part 10 reader (demo STOW, tests)
  dicom.js           minimal Part 10 writer + PNG encoder (demo data only)
  mock-dicomweb.js   demo QIDO/WADO/STOW server with synthetic studies
  viewer.test.js     integration tests (node:test)
web/src/
  main.js, app.js    UI: search, results, series rail, viewer controls, settings
  viewer.js          Cornerstone3D engine, tool group, stack loading
  api.js             gateway client + DICOM value formatting
scripts/dev.mjs      zero-dependency dev runner (demo + gateway + Vite)
```

- **Images** are fetched per instance via `wadouri:${origin}/api/instance?…`. The gateway unwraps
  the WADO-RS `multipart/related` envelope and returns a plain Part 10 stream, so the browser
  decodes real DICOM pixel data (window/level, measurements) without ever seeing PACS credentials.
- **Thumbnails** use WADO-RS `/rendered`, falling back to the first instance of the series if the
  server does not implement series-level rendering.
- **Credentials** stay in the gateway; the browser only talks to its own origin.
- **No AE Title anywhere**: the whole DICOM layer is HTTP.

## 5. Limits worth knowing

- A real PACS may require a VPN/allow-list for the workstation running the gateway; `104/105` are
  DIMSE ports and are not used here.
- If an INFINITT installation exposes **only** DIMSE (no DICOMweb endpoint), run a DICOMweb→DIMSE
  proxy and point this viewer at the proxy (C-FIND/C-GET work without a destination AE). See
  `docs/CONNECTING-INFINITT.md`.
- Multi-frame instances are shown by instance; frame-level cine for a single multi-frame object is
  not implemented yet (each instance is one frame in the demo data).
- The gateway is a single-user, in-process configuration: run one instance per PACS/credential pair,
  and put it behind your reverse proxy / hospital SSO before exposing it beyond a workstation.

## 6. Tests

```bash
npm test
```

Covers the DICOM writer/parser round-trip, multipart handling, DICOM JSON normalisation and a full
gateway ↔ demo-DICOMweb run (search, paging, series/instances, WADO unwrap, thumbnails, STOW
idempotency, config validation, 404 shape).
