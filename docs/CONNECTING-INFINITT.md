# Connecting the viewer to INFINITT PACS

The viewer speaks **DICOMweb** only. That is what removes AE Titles: everything is an HTTPS request
to a URL, not a DICOM association between two AE Titles. This note covers what to ask for, how to
test it, and what to do when an installation cannot offer DICOMweb.

## 1. What you need from the PACS administrator

| Item | Example | Notes |
| --- | --- | --- |
| DICOMweb base URL | `https://pacs.hospital.org/dicomweb` | must be reachable **from the machine running the gateway** |
| Optional per-service roots | `/qido-rs`, `/wado-rs`, `/stow-rs` | only if the installation splits them |
| Auth mode | none / Basic / Bearer / custom header | whatever the INFINITT web API uses |
| Credentials | service account or API token | read-only for search/view; write for STOW |
| TLS chain | public CA or internal CA | if internal, either install the CA or set `PACS_TLS_INSECURE=1` |
| Firewall | 443 (or 80) | **not** 104/105 — those are DIMSE |

Ask specifically for: *"the DICOMweb (QIDO-RS / WADO-RS / STOW-RS) endpoint of the INFINITT PACS /
IHP installation, with its authentication method"*. INFINITT Healthcare Platform advertises
DICOMweb alongside DICOM, HL7, IHE (WADO/QIDO/STOW-RS) and REST APIs, so this is normally available;
older PACS-only deployments may expose only DIMSE (see §6).

## 2. Getting the address out of the installed INFINITT client

The INFINITT client normally does **not** show a "DICOMweb URL": it talks DIMSE to the PACS
(104/105) plus its own web services. What it does reveal is the server host, the web port and
sometimes the portal URL — enough to start from. Menu names differ between PACS versions
(3.x / 5.x / 7.x), so try these in order.

### 2.1 Client connection settings

- Open the login dialog / gear icon, or **Tools → Options → Server / Connection**: you get the PACS
  server name or IP, the DICOM port (104), the query port (105) and the web port (80/443). Write down
  the host and the web port.
- **Help → About / System Information** in several builds lists the "Web server URL" or "Portal URL"
  used by the embedded viewer — that host is what you probe.

### 2.2 Watch which sockets the client opens

While the client opens a study, list its established connections (`netstat -ano -p tcp` on Windows;
`lsof -nP -iTCP -sTCP:ESTABLISHED | grep -i infinitt` on macOS/Linux). Map the PID to the INFINITT
executable with `tasklist /FI "PID eq <pid>"`. Connections on **443/80** are the web/API host;
104/105 are DIMSE and irrelevant here.

### 2.3 Use the browser-based viewer and DevTools

Sign in to the INFINITT web portal (PACS Web / ULite) in Chrome or Edge → <kbd>F12</kbd> →
**Network** → **Fetch/XHR** → open a study and scroll. Requests such as `/dicomweb/studies?…`,
`/qido-rs/studies`, `/wado-rs/studies/…` or `/api/…` show the real host and path prefix.
Right-click → **Copy → Copy as cURL** gives you the exact URL and the `Authorization` header shape.

Caveat: the portal's patient list may come from INFINITT's own REST API rather than DICOMweb — only
`/studies…`, `/series…`, `/instances…` requests are DICOMweb.

### 2.4 Search the client's configuration files and logs

Windows locations worth grepping: `C:\Program Files\INFINITT`, `C:\Program Files (x86)\INFINITT`,
`%ProgramData%\INFINITT`, `%APPDATA%\INFINITT`, `%LOCALAPPDATA%\INFINITT`.

```bat
findstr /s /i /c:"http" *.ini *.xml *.config *.json *.log
```

macOS/Linux: `grep -ril "https\?://" ~/Library/Application\ Support ~/.config 2>/dev/null | head`.
Server names and portal URLs in those files point at the same web host; client logs often contain
the full URL including the virtual directory.

### 2.5 Ask the PACS administrator (fastest, and the only way to enable it)

DICOMweb is a service that has to be enabled and published: INFINITT PACS Administrator /
Configuration → server or system settings → **DICOM Web / Open API / REST API** (wording varies by
version), where the context path and port live. Ask for:

> "The DICOMweb base URL (QIDO-RS / WADO-RS / STOW-RS), its authentication method, and whether the
> service is enabled for a service account."

Note the client may reach the PACS through a load-balanced VIP rather than the server's own address
(INFINITT deployments commonly front 80/443, 104, 105 and 204 with separate VIPs), so the hostname
that works in the client is not necessarily the one serving DICOMweb — ask network/IT for the web VIP.

### 2.6 Confirm what you found

Once you have a host, the bundled probe checks the usual paths and tells you whether it is really
DICOMweb and whether your credentials work:

```bash
npm run discover -- https://pacs.hospital.org
npm run discover -- https://pacs.hospital.org --user viewer --pass '…'      # or --bearer … / --insecure
```

`200` + `application/dicom+json` → root found · `401/403` → path exists, credentials wrong ·
`404` → wrong path · HTML → you hit the portal, not DICOMweb. The script prints the exact
`PACS_DICOMWEB_ROOT=…` line to use.

## 3. Find the root yourself

With a base host and credentials, probe for DICOMweb with `curl` — a working QIDO-RS endpoint
answers DICOM JSON (or `[]`) with HTTP 200:

```bash
BASE=https://pacs.hospital.org
for p in dicomweb qido-rs wado-rs dcm4chee-arc/aets/INFINITT/rs api/dicomweb; do
  echo "== $p"
  curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
       -H 'Accept: application/dicom+json' "$BASE/$p/studies?limit=1"
done
```

- `200` + `application/dicom+json` → that is your QIDO root.
- `401/403` → the path exists but credentials are missing/wrong.
- `404` → wrong path.
- HTML back → you hit the web UI, not DICOMweb.

Then check WADO-RS with one real study UID (`{study}` from the QIDO result):

```bash
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
     -H 'Accept: multipart/related; type="application/dicom"; transfer-syntax=*' \
     "$BASE/dicomweb/studies/$STUDY/series"      # QIDO series
```

## 4. Configure

### UI (recommended for a first connection)

1. `npm run dev` (or `npm run build && npm start`), open the viewer.
2. **Connection** in the top bar.
3. DICOMweb base URL, authentication type, credentials, optionally *Allow self-signed TLS*.
4. **Test connection** — the gateway performs `GET {qido}/studies?limit=1` and reports latency,
   the number of matches and the newest patient, which proves search *and* credentials in one step.
5. **Save & connect** — stored in `.data/config.json` (mode `600`), secrets excluded from API responses.

### Environment variables

```bash
export PACS_DICOMWEB_ROOT=https://pacs.hospital.org/dicomweb
export PACS_AUTH_TYPE=bearer
export PACS_TOKEN='eyJhbGciOi…'
# or: PACS_AUTH_TYPE=basic PACS_USERNAME=viewer PACS_PASSWORD=…
# or: PACS_AUTH_TYPE=header PACS_AUTH_HEADER_NAME=X-Api-Key PACS_AUTH_HEADER_VALUE=…
export PACS_TLS_INSECURE=1          # only for lab / self-signed deployments
npm start
```

Environment values win over the stored file, which is handy for containers:

```yaml
services:
  inf-web-viewer:
    image: node:22-alpine
    working_dir: /app
    command: sh -c "npm --prefix web install && npm run build && npm start"
    environment:
      PACS_DICOMWEB_ROOT: https://pacs.hospital.org/dicomweb
      PACS_AUTH_TYPE: basic
      PACS_USERNAME: viewer
      PACS_PASSWORD: ${PACS_PASSWORD}
    ports: ["8080:8080"]
```

Put TLS in front of the gateway (nginx, Caddy, hospital reverse proxy) — it serves plain HTTP.

## 5. Mapping the viewer to the three services

| Viewer action | Request | DICOMweb replace­ment for |
| --- | --- | --- |
| Search studies | `GET {qido}/studies?PatientName=CHEN*&StudyDate=20260101-20261231&limit=50&offset=0` | C-FIND study root |
| Series list | `GET {qido}/studies/{study}/series` | C-FIND series level |
| Instance list | `GET {qido}/studies/{study}/series/{series}/instances` | C-FIND image level |
| Show image | `GET {wado}/studies/{study}/series/{series}/instances/{sop}` (`Accept: multipart/related; type="application/dicom"`) | C-GET / C-MOVE |
| Thumbnail | `GET {wado}/…/instances/{sop}/rendered` (or `…/series/{series}/rendered`) | — (rendered JPEG/PNG) |
| Send series/study | `POST {stow}/studies` multipart/related | C-STORE |

Attribute names follow PS3.18: `PatientName`, `PatientID`, `AccessionNumber`, `ModalitiesInStudy`,
`StudyDate` (`from-to`, open-ended `20260101-`), `limit`, `offset`, `includefield`.

Wildcards/fuzzy search: QIDO supports `*`/`?`; INFINITT's native fuzzy symbols (`*`, `,`, `+`, `=`,
`!`, `^`) are passed through untouched when you type them in the patient-name field and tick
**Fuzzy matching** (which adds `fuzzymatching=true`).

## 6. Send (STOW-RS) specifics

- `POST /api/send` with `{ "studyInstanceUID": "…" }` sends a whole study, add
  `"seriesInstanceUID"` for one series, or `"sopInstanceUIDs": ["…"]` for individual images.
- The gateway retrieves each instance over WADO-RS, rebuilds the multipart body and posts it to the
  STOW root. Instance counts above `PACS_MAX_SEND_INSTANCES` (default 250) are refused.
- Response handling: `200` all stored, `202`/`409` partial or refused — the viewer surfaces the
  upstream status and the number of retrieved/sent instances, and lists retrieve failures.
- Sending back into the same PACS creates a new copy (or is rejected as duplicate, depending on the
  server configuration). Many sites keep a separate "teaching"/archive PACS for STOW tests.

## 7. If the installation exposes only DIMSE

A browser cannot open a DICOM association, and this viewer does not try to. If the PACS has no
DICOMweb endpoint, put a **DICOMweb → DIMSE proxy** next to it and point the viewer at the proxy:

```
Browser → this gateway → DICOMweb proxy → [C-FIND / C-GET] → INFINITT PACS (104/105)
```

- Prefer **C-GET** in the proxy: unlike C-MOVE it needs no destination AE Title on the PACS, which
  keeps the "no AE Title anywhere" property.
- The proxy still needs its own local AE Title to *initiate* associations; that is a proxy
  configuration detail, not something the viewer or its users configure.
- Popular choices: dcm4chee-arc (DICOMweb front end), Orthanc with the DICOMweb plugin, or a small
  custom proxy. Once it serves `/studies` over HTTP, this viewer works unchanged.

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `502` / "DICOMweb responded 404" on search | wrong base URL | probe the paths in §3 |
| `401` / `403` | credentials rejected | check auth type; Basic needs `user:password`, Bearer needs a fresh token |
| `UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `self-signed certificate` | internal CA | install the CA, or set `PACS_TLS_INSECURE=1` |
| Search works, images fail (`502` on `/api/instance`) | WADO-RS restricted or returns HTML | test the WADO URL directly; some sites enable QIDO only for service accounts |
| Thumbnails blank, images fine | server has no `/rendered` | harmless — the viewer falls back to series/instance rendering |
| Images load but look flat/black | unusual VOI or `MONOCHROME1` | use **Reset** / **Invert**, or drag W/L |
| Everything times out | VPN/firewall between gateway and PACS | allow the gateway host to the DICOMweb port |
| Demo data appears instead of the PACS | no root configured | set `PACS_DICOMWEB_ROOT` or save it in **Connection** |

`GET /api/health?probe=1` returns the effective roots plus the probe result — the quickest way to
confirm what the gateway is actually talking to.
