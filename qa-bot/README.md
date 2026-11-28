# QA bot

Standalone end-to-end QA crawler for this React + Django stack. Drives a real
Chromium against a running frontend, exercises every route it can reach on
desktop and mobile, and reports what broke — with the source file that owns it.

Self-contained: it lives entirely in this folder with its own `package.json`, so
installing it touches neither `frontend/package.json` nor the Django
requirements. Nothing outside `qa-bot/` is read for anything but route mapping,
and nothing outside `qa-bot/output/` is written.

## Install

```bash
cd qa-bot
npm install
npm run install-browser     # downloads the Chromium build Playwright drives (~200 MB)
```

Already have Google Chrome installed? Skip the download and drive that instead:

```bash
cd qa-bot
npm install
QA_BROWSER_CHANNEL=chrome npm run qa
```

## Run

Start both halves of the stack first, in separate terminals:

```bash
# terminal 1 — Django
cd backend && source .venv/bin/activate && python manage.py runserver   # defaults to 8002

# terminal 2 — React (vite.config.js pins port 5173)
cd frontend && npm run dev
```

Then:

```bash
cd qa-bot
npm run qa
```

Output lands in `qa-bot/output/`:

| File | Contents |
|---|---|
| `QA_REPORT.md` | Human-readable report: summary, findings by severity, suspected files, proposed fixes |
| `qa-results.json` | Every raw finding plus the discovered route map |
| `screenshots/` | PNG of each failing state |

Exit code is `1` if anything Critical was found, `0` otherwise, so this can gate
CI later. A crash in the bot itself exits `2`.

## Configuration

All via environment variables — **no credential is ever hardcoded, written to
the results file, or printed in the report** (they are redacted from error
strings too).

| Variable | Default | Purpose |
|---|---|---|
| `QA_FRONTEND_URL` | `http://localhost:5173` | Vite dev/preview server |
| `QA_BACKEND_URL` | `http://localhost:8002` | Django server (`core/apps.py` patches runserver's default port) |
| `QA_EMAIL` / `QA_PASSWORD` | — | Player/organizer account; without these, only public routes are tested |
| `QA_ADMIN_EMAIL` / `QA_ADMIN_PASSWORD` | — | Staff account, for the `/admin/*` routes |
| `QA_ALLOW_WRITES` | `0` | `1` lets it submit non-destructive forms (see below) |
| `QA_BROWSER_CHANNEL` | — | `chrome` or `msedge` drives an already-installed browser instead of Playwright's bundled Chromium — skip `npm run install-browser` entirely |
| `QA_HEADFUL` | `0` | `1` shows the browser |
| `QA_MAX_PAGES` | `60` | Page cap per pass |
| `QA_SLOW_MS` | `2000` | Slow-request threshold |
| `QA_MAX_INTERACTIONS` | `8` | Controls clicked per page |
| `QA_NAV_TIMEOUT` | `20000` | Per-navigation timeout (ms) |
| `QA_FORM_EMAIL` | `qa-bot@example.test` | Value used for email fields |

Example:

```bash
QA_EMAIL=player@example.com QA_PASSWORD='...' \
QA_ADMIN_EMAIL=admin@example.com QA_ADMIN_PASSWORD='...' \
npm run qa
```

## Write safety

This bot is expected to run against a developer's own database, so it is
deliberately cautious:

- Controls whose label matches delete / remove / disqualify / reject / cancel /
  pay / checkout / logout / reset and similar are **never clicked**. They are
  recorded as `skipped-destructive` instead.
- Forms are always **filled** (which exercises client-side validation) but only
  **submitted** when they look read-only (search/filter), unless
  `QA_ALLOW_WRITES=1`.
- With `QA_ALLOW_WRITES=1` it may create real records. Point it at a disposable
  database.

Note that login is throttled server-side at 10/min (`DEFAULT_THROTTLE_RATES` in
`config/settings.py`), so back-to-back runs with credentials can hit a 429.

## What it checks

1. **Reachability** — frontend, `/api/health/` (falling back to
   `/api/core/health/`), and a real API endpoint, before crawling anything.
2. **Crawl** — every static route parsed out of `frontend/src/App.jsx`, plus
   internal links discovered along the way, at 1440x900 and 390x844, once
   anonymously and once per set of credentials supplied.
3. **Interactions** — buttons, tabs, role-based controls, modals and form fields,
   with the safety rules above.
4. **Full-stack failures** — `console.error`, uncaught `pageerror`, any response
   `>= 400`, `requestfailed` (which is how the browser surfaces CORS and
   connection problems), slow API calls, and WebSocket errors/closures.
5. **UI and assets** — broken images (`naturalWidth === 0`), blank or crashed
   views, horizontal overflow (`scrollWidth > innerWidth`), and controls that
   produce no observable change when clicked.

### On WebSockets

There is no WebSocket layer in this project: no `channels` in `INSTALLED_APPS` or
`requirements.txt`, `config/asgi.py` is a plain `get_asgi_application()`, and the
frontend contains no `WebSocket`/`ws://` usage. The bot still monitors them, so
the check is already in place if real-time is added — but the report says plainly
that none were observed rather than implying that something was tested.

## Files

| File | Role |
|---|---|
| `run-qa.mjs` | The crawler: preflight, crawl, interact, capture, write evidence |
| `analyze.mjs` | Turns `qa-results.json` into `QA_REPORT.md`; also runnable standalone |
| `lib/project-map.mjs` | Parses `frontend/src/App.jsx` and every `backend/*/urls.py` so findings can name the owning file |

`lib/project-map.mjs` is why the report can say "`backend/brackets/views.py` →
`MatchResultView`" instead of just "an API call failed". It reads the project
rather than hardcoding a table, and degrades to omitting the line if a file's
shape changes.
