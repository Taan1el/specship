# SpecShip

SpecShip is a product-spec tracker. Small teams use it to move a feature from
a written requirement through review to shipped, with one shared view for
owner, priority, and delivery status.

[![CI](https://github.com/Taan1el/specship/actions/workflows/ci.yml/badge.svg)](https://github.com/Taan1el/specship/actions/workflows/ci.yml)
[![Pages](https://github.com/Taan1el/specship/actions/workflows/pages.yml/badge.svg)](https://github.com/Taan1el/specship/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Live demo:** https://taan1el.github.io/specship/

The demo runs entirely in your browser: no backend, no account and no API
key. It opens on sample data (with a "Reset sample data" control), and a
second data source, "Your workspace", keeps your own specs as Markdown files
in this browser. See [Use it with your own data](#use-it-with-your-own-data).

## Screenshot

![SpecShip spec reader with the spec list on the left and the selected spec as a document](docs/screenshots/specship-desktop.png)

More in [docs/screenshots](docs/screenshots), including the New spec dialog and the mobile layout.

## Features

- A spec reader: the left column lists specs grouped by delivery status
  (`Backlog`, `In progress`, `Review`, `Shipped`) and can be filtered by
  status; the right side shows the selected spec as a document with the
  requirement as prose and the acceptance criteria as a numbered list.
- Move the open spec to its next delivery status with one click.
- Create a spec from the New spec dialog; the API validates the input and
  rejects incomplete or too-short fields with a specific message.
- A one-line tally of specs, shipped specs, and high-priority specs, plus a
  sync indicator for the connection to the API (shown when the app runs against the API).
- Edit and delete specs in the browser build, tick acceptance criteria as
  checkboxes, and get a suggestion (not a forced move) to advance a spec once
  every criterion is ticked.
- Every spec is a Markdown file: import many files at once (or drop them on
  the page) with a preview of what is new, changed, unchanged or in conflict,
  and export one spec, a zip of one file per spec, or one combined file.
- Print or save any spec as a PDF from the browser, with a print layout that
  shows only the spec.
- Works two ways from the same code: against the real Express API, or fully
  in the browser in demo mode (see [docs/architecture.md](docs/architecture.md#demo-mode)).

## Use it with your own data

The live demo is a local-first tool: choose **Your workspace** in the bar
under the header and your specs are saved in this browser (IndexedDB), with
no server, no account and no API key.

**What to import.** Markdown files, one spec per file, or several specs in one
combined file. A spec file looks like this:

```markdown
---
id: spec-intake-dashboard
title: Spec intake dashboard
status: In progress
priority: High
owner: Frontend
updated: 2026-09-10T00:00:00.000Z
---

Product teams need a clear view of new feature requests before planning
delivery work.

## Acceptance criteria

- [x] Show incoming feature requests in a scannable layout.
- [ ] Track owner, priority, and delivery status for each spec.
```

`id`, `title`, `status` (`Backlog`, `In progress`, `Review` or `Shipped`) and
`updated` are required. `priority` (`High`, `Medium` or `Low`, default
`Medium`) and `owner` are optional. The front matter is a strict subset of
YAML (one `key: value` per line, values plain or in quotes); other keys are
kept and written back on export. The requirement is the prose before the
`## Acceptance criteria` heading, and the criteria are a GitHub task list.
CRLF line endings and a byte order mark are accepted. A file that does not
follow the format is listed with the line that is wrong.

**What you get.** An import preview that sorts every spec by id into new,
changed, unchanged, and conflicts where your saved copy is newer (a conflict
keeps your copy unless you choose to replace it), then a confirmation that
states the counts. Specs can be edited, deleted and ticked off, and exported
as one `.md` file, as a zip with one file per spec, or as one combined `.md`
file that can be imported again. A quiet reminder to download a backup shows
while you have changes that are not in a file. Use **Print or save PDF** on an
open spec for a clean print layout.

**What stays on your machine.** Everything. The page makes no requests to
other hosts (a Content-Security-Policy in the built page allows only its own
files), keeps your specs in this browser's storage, and works offline after the
first visit. Clearing site data removes the workspace, so keep a downloaded
backup.

**What this is not.** SpecShip tracks specs on this device only. It does not
sync between browsers or connect to an issue tracker, so a spec reaches
another machine only when you export it and import it there.

Editing, deleting and importing are part of the browser build. The Express API
keeps its original routes (list, create and move a spec), so those actions are
not offered when the app runs against the API.

## Getting started

Prerequisites: Node.js 24 or later (tested with 24.14.1) and npm 11 or later
(tested with 11.11.0). No database is required for local development; the
API falls back to an in-memory store when `DATABASE_URL` is not set.

Install dependencies:

```bash
npm install
```

Start the API (defaults to port 4175):

```bash
npm run dev:api
```

Start the frontend in another terminal (defaults to port 5173, and proxies
`/api` to the address above):

```bash
npm run dev
```

Open http://localhost:5173.

### Environment variables

All variables are optional. See [.env.example](.env.example).

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `PORT` | `npm run dev:api`, `npm run start:api` | `4175` | Port the Express API listens on. |
| `DATABASE_URL` | `npm run dev:api`, `npm run start:api` | unset | PostgreSQL connection string. Without it, the API uses an in-memory store. |
| `LOG_LEVEL` | API | `info` (`silent` under tests) | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. |
| `TRUST_PROXY` | API | `0` | How many reverse proxies sit in front of the API. Only that many `X-Forwarded-For` entries are believed when the rate limits pick the client address. A hop count; `true` is refused. |
| `RATE_LIMIT_READ_RPM` | API | `600` | GET requests per minute per client address on `/api`. |
| `RATE_LIMIT_WRITE_RPM` | API | `60` | POST and PATCH requests per minute per client address on `/api`. |
| `SHUTDOWN_TIMEOUT_MS` | API | `10000` | How long open requests may run after SIGTERM or SIGINT before the server exits anyway. |
| `VITE_API_TARGET` | `npm run dev` | `http://127.0.0.1:4175` | Where the Vite dev server proxies `/api` requests. Dev only. |
| `VITE_DEMO_MODE` | `npm run build:pages` | `true` (set in `.env.pages`) | Switches the frontend to the in-browser demo client instead of the real API. |

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Start the Vite dev server for the frontend. |
| `npm run dev:api` | Start the Express API with `tsx`. |
| `npm run build` | Type-check and build the frontend (`dist/`) and the API (`dist-server/`). |
| `npm run build:pages` | Build the static demo site for GitHub Pages (`dist/`), with demo mode on and the `/specship/` base path. |
| `npm run lint` | Run `oxlint`. |
| `npm run start:api` | Run the compiled API from `dist-server/`. Used by the Docker image. |
| `npm test` | Run the Vitest suite. |
| `npm run preview` | Serve the last `npm run build` output locally. |

## How it works

`shared/spec.ts` defines the one `ProductSpec` type that the frontend and API
both use. `shared/specStore.ts` (the in-memory store) and
`shared/validation.ts` (the Zod schemas) have no Node-only dependencies, so
the same code runs inside the Express server and inside the browser.

The frontend never calls `fetch` directly. It goes through `src/services`,
which exposes one function per API route and picks an implementation based
on `VITE_DEMO_MODE`:

```mermaid
flowchart LR
    UI["React UI (src/App.tsx)"] --> Services["src/services"]
    Services -->|VITE_DEMO_MODE=false| API["Express API (server/)"]
    Services -->|VITE_DEMO_MODE=true| Demo["In-browser demo client"]
    API --> Shared["shared/specStore.ts + shared/validation.ts"]
    Demo --> Shared
    API --> PG[(PostgreSQL, optional)]
    Demo --> LS[(localStorage: sample data)]
    Demo --> IDB[(IndexedDB: Your workspace)]
```

```
specship/
├── src/            React UI, the API/demo client in src/services, and the
│                   local-first modules in src/local
├── shared/         Types, the in-memory store, and validation used by both sides
├── server/         Express API and the PostgreSQL store
├── docs/           Architecture notes, demo guide, screenshots
└── .github/        CI and GitHub Pages workflows
```

## API reference

A `ProductSpec` looks like this:

```ts
{
  id: string
  title: string
  owner: string
  status: 'Backlog' | 'In progress' | 'Review' | 'Shipped'
  priority: 'Low' | 'Medium' | 'High'
  requirement: string
  acceptanceCriteria: string[]
  updatedAt: string // ISO date
}
```

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/livez` | - | `200` `{ "ok": true }` while the process runs. Touches nothing else. |
| GET | `/readyz` | - | `200` `{ "ok": true }` when the store answers; `503` while shutting down or when PostgreSQL cannot be reached. |
| GET | `/api/health` | - | `200` `{ "ok": true }` |
| GET | `/api/specs` | - | `200` `ProductSpec[]` |
| GET | `/api/specs/:id` | - | `200` `ProductSpec` with an `ETag` header |
| POST | `/api/specs` | `{ title, owner, priority, requirement, acceptanceCriteria }` | `201` created `ProductSpec` (starts in `Backlog`), with `Location` and `ETag` |
| PATCH | `/api/specs/:id/status` | `{ status }` | `200` updated `ProductSpec` with its new `ETag` |

`PATCH /api/specs/:id/status` takes an optional `If-Match` header. With the
`ETag` from an earlier read, the change is applied only if nobody changed the
spec since; otherwise the answer is `412` and nothing is written. Without the
header the change is applied as before.

Bodies must be JSON (`Content-Type: application/json`) and at most 64 kB.
Each route takes exactly the fields listed: an unknown body field or query
parameter is a `400`, not silently dropped. Spec ids are letters, digits, dot,
dash or underscore, up to 100 characters.

Every response carries security headers (HSTS, `nosniff`, a deny-all
Content-Security-Policy, `Referrer-Policy`, `Permissions-Policy`, no
`X-Powered-By`) and an `X-Request-Id` (a valid incoming one is kept). `/api`
responses are sent with `Cache-Control: no-store`. CORS is not enabled: the
dashboard calls the API from the same origin (the Vite dev server proxies
`/api`).

Validation, on `POST /api/specs`: `title` 3–200 characters, `owner` 2–100
characters, `priority` one of `Low`/`Medium`/`High`, `requirement` 10–5000
characters, and 1–25 non-empty `acceptanceCriteria` entries of at most 500
characters each. Surrounding whitespace is trimmed before length checks.

### Errors

Every error response is `application/problem+json` (RFC 9457) with `type`,
`title`, `status`, `detail` (what went wrong and what to do) and
`instance` (the request id). It also keeps the stable `code` and short
`error` string that earlier versions sent; branch on `code`, not on the
message text. Validation errors also include field-level `issues` (for
example `{ "path": ["title"], "message": "..." }`).

| HTTP status | Code | Meaning |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | Request fields failed validation. |
| 400 | `INVALID_JSON` | The request body could not be parsed as JSON. |
| 404 | `SPEC_NOT_FOUND` | The requested spec does not exist. |
| 404 | `NOT_FOUND` | The requested route does not exist. |
| 412 | `SPEC_CHANGED` | `If-Match` named an older version of the spec. Read it again, then repeat the change. |
| 413 | `PAYLOAD_TOO_LARGE` | The JSON body exceeded the 64 kB limit. |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | The body was sent as something other than JSON. |
| 415 | `UNSUPPORTED_ENCODING` | The request uses an unsupported charset or content encoding. |
| 429 | `RATE_LIMITED` | Too many requests from one address. `Retry-After` says how many seconds to wait. |
| 500 | `INTERNAL_ERROR` | An unexpected server or storage failure. No internal details are sent to the client; the server log has them. |
| 503 | `SHUTTING_DOWN`, `STORE_UNAVAILABLE` | Only from `/readyz`. |

### Logs

The API writes one JSON line per request to stdout (method, path without the
query string, status, duration, client address and request id), plus lines
for startup, shutdown, created specs, status changes and failures with their
stack. Authorization and cookie headers, and the password in a PostgreSQL URL,
are replaced with `[redacted]`. Probe requests are not logged.

### Storage

With `DATABASE_URL` set, the API keeps one connection pool, applies numbered
schema changes once (the applied count is stored in `specship_schema`, and
two servers starting together take turns under an advisory lock), seeds the
sample specs into an empty table, and closes the pool on shutdown. A database
from 1.1 is picked up as it is. A schema newer than the server stops it with a
message instead of guessing.

Full details in [docs/architecture.md](docs/architecture.md#error-responses).

## Testing

```bash
npm test
```

Tests, by area:

- `shared/specStore.test.ts`: the in-memory store (create, list, status
  updates, and updating a spec that does not exist).
- `server/app.test.ts`: every API route, validation, and error path
  (malformed JSON, oversized body, unsupported encoding, not found, storage
  failures), with `supertest`.
- `server/hardening.test.ts`: security headers, 415 and unknown fields,
  rate limits and proxy hops, ETag and `If-Match`, the probes, JSON logs and
  redaction, settings, shutdown, and the PostgreSQL store's migrations and
  parameters against a stand-in pool. CI also runs the API against a real
  PostgreSQL service and restarts it.
- `src/services/api.test.ts` and `src/services/demoApi.test.ts`: the real
  and demo API clients, including validation errors and persistence.
- `src/App.test.tsx`: filtering, moving a spec, creating a spec, and the
  error-handling paths (a rejected request shows its message; an
  unreachable API keeps the saved state and asks for a retry).
- `src/utils/pluralize.test.ts`: singular and plural counts for the stats
  strip and spec groups.
- `src/local/*.test.ts`: the Markdown reader and writer (round trips, front
  matter errors with line numbers, CRLF and byte order mark, unknown fields),
  the zip writer (CRC-32 and archive structure), the import merge preview, the
  IndexedDB workspace (revision checks, other tabs, unreadable data) and the
  offline worker update path. `localBuild.test.ts` builds the Pages site and
  checks the Content-Security-Policy and the precache list.
- `src/App.local.test.tsx` and `src/App.local.a11y.test.tsx`: the browser
  build end to end (edit, delete, tick criteria, import, export, print,
  data source switching) and axe checks on each new screen.
- `src/App.a11y.test.tsx`: automated accessibility checks (axe, WCAG 2 A and
  AA rules) on the list with the document view and on the New spec dialog.
  jsdom cannot compute colors, so color contrast is checked outside jsdom.

## Deployment

**Docker.** `docker compose up --build` runs the API with PostgreSQL on port
4175; the API waits until PostgreSQL reports healthy. The image is a
multi-stage build with production packages only, runs as the unprivileged
`node` user, and has a `HEALTHCHECK` on `/livez`. Point an orchestrator's
readiness check at `/readyz`. `docker stop` sends SIGTERM: the server stops
reporting ready, finishes open requests and closes the pool. CI builds and
runs the image on every push, checks the probes and headers, waits for the
health check and checks a clean stop.

**GitHub Pages.** `npm run build:pages` builds the static demo into `dist/`.
`.github/workflows/pages.yml` runs it on every push to `master`; the deploy
step is skipped while this repository is private and starts working once it
is made public.

## Design notes and limitations

- The in-memory store is the default for local runs; data is lost on
  restart unless `DATABASE_URL` points at a real PostgreSQL database.
- Demo mode keeps sample data in the browser's `localStorage` and Your
  workspace in IndexedDB. Neither is shared between devices or visitors, and
  clearing site data removes both. Saved sample data is checked on load;
  entries that do not pass are left out and the page says how many.
- There is no authentication. Anyone who can reach the API can read and
  write every spec. Do not deploy this with real secrets or sensitive
  requirement text.
- Rate limits are counted per server process. Several API instances behind a
  load balancer each keep their own count.

## Roadmap

- Authentication, so specs are not writable by anyone with the URL.
- Support more than one acceptance criterion in the create form (the API
  already accepts a list; the form only collects one today).
- Deploy previews for pull requests.

## License

[MIT](LICENSE)
