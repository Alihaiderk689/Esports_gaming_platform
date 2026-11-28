---
feature: deployment-ops
status: stable
last_updated: 2026-11-28
paths:
  - .github/workflows/
  - backend/entrypoint.sh
  - backend/Dockerfile
  - docker-compose.yml
  - frontend/vercel.json
  - frontend/nginx.conf
  - backend/config/settings.py
related_docs:
  - docs/OPERATIONS.md
  - docs/SECURITY_CHECKLIST.md
  - docs/ARCHITECTURE.md#deployment-architecture
---

# Deployment & operations (CI/CD, hosting, incident history)

## What it does

Not a product feature — the deploy pipeline and production operational behavior. Kept as its own memory file because several past incidents here are non-obvious and easy to silently reintroduce.

## How it works

```
git push → GitHub Actions CI (ci.yml): Django tests (real Postgres container), frontend lint/typecheck/build
    ↓ (main only, CI must pass)
GitHub Actions Deploy job (deploy.yml): protected "production" environment, manual approval gate
    ↓
curl → Render deploy hook  +  curl → Vercel deploy hook
    ↓
Render rebuilds backend Docker image / Vercel rebuilds frontend, each on its own pipeline
```

GitHub Actions never builds/pushes a Docker image itself — only pings the two deploy hooks (`RENDER_DEPLOY_HOOK_URL`/`VERCEL_DEPLOY_HOOK_URL` repo secrets). Exactly **one** environment (production) — no staging deploy exists.

**Every container boot** runs `backend/entrypoint.sh`: `migrate --noinput` → `collectstatic --noinput` → `exec gunicorn`. `set -e` means a migration failure stops the boot entirely (Render reports a failed deploy, not a running-but-broken one) — if the backend is serving any traffic at all, migrations already succeeded for that boot.

## Known incidents — read before touching Render config, Dockerfile CMD, or settings.py fail-loud checks

- **Render "Docker Command" override silently bypasses `entrypoint.sh`.** A dashboard-level override (Settings → Deploy → Docker Command) replaces *both* `CMD` and `ENTRYPOINT` — this happened for real and meant migrations silently never ran on any deploy, indefinitely, no error anywhere. Symptom: `relation "X" does not exist` for an obviously-migrated table. Check that field is empty before chasing anything else.
- **`BREVO_API_KEY` unset in production surfaces as a misleading `DATABASES is improperly configured` error** when it fires during `entrypoint.sh`'s `migrate --noinput` step (Django's management-command bootstrapping partially swallows the real `ImproperlyConfigured`). The deploy still correctly fails — check `BREVO_API_KEY`/`SECRET_KEY`/`JWT_SECRET_KEY` first whenever you see the DATABASES error, before assuming the connection string is wrong.
- **The worker-boot crash loop** (fully diagnosed, three stacked causes, all fixed in code — see rag-chat.md's "Invariants & gotchas" for the code-level fix): eager model loading at import time + `--workers 3` on a 512MB instance + a slow CPU-bound model load exceeding gunicorn's `--timeout 120`. Fixed via lazy model loading + `--workers 1`. If it recurs, `python -c "import django; django.setup(); import rag_chat.urls"` timed should be ~3s, not longer.
- **Render env var changes don't reliably trigger an automatic redeploy** — use Manual Deploy → Deploy latest commit after editing an env var.
- **`ALLOWED_HOSTS` missing the real Render domain** → `DisallowedHost` on every request. Has shipped misconfigured before.
- **CI's `GROQ_API_KEY: ci-test-groq-key`** and **`SECURE_SSL_REDIRECT`/`SESSION_COOKIE_SECURE`/`CSRF_COOKIE_SECURE: "False"`** in `ci.yml`'s backend-tests job are both load-bearing, not incidental: removing the Groq key breaks every test at import (see rag-chat.md); removing the security-cookie overrides causes ~150 unrelated-looking test failures because `SecurityMiddleware` 301-redirects every Django test-client request when `DEBUG=False` and these are unset (the test client doesn't follow redirects) — this exact failure mode has happened before.
- **Health check** (`/api/health/` and `/api/core/health/`, same view, `AllowAny`, no DB/external-service call): `.github/workflows/health-check.yml` pings every 5 min (best-effort — real gaps of 20-30 min observed, a GitHub Actions scheduler limitation, not a workflow bug) as a Render free-tier keep-alive. An isolated failed run is expected noise; only several *consecutive* failures indicate a real outage.

## Invariants & gotchas

- No background job queue exists anywhere (no Celery/RQ/django-q) — every "job-like" operation (email, Cloudinary/Groq/Chroma calls) runs synchronously inline in the request/response cycle. Don't assume something is queued/retried in the background; it isn't.
- No caching layer configured (no Redis/Memcached `CACHES`, no `@cache_page`) — the only cache-adjacent thing is DRF throttle counters using Django's default `LocMemCache`, which is **per-process** without `REDIS_URL` set (effective rate = configured rate × worker/instance count). Set `REDIS_URL` in production.
- Two unscheduled cleanup commands exist but nothing runs them automatically: `flushexpiredtokens` (SimpleJWT's own) and `cleanup_pending_registrations` (this repo's) — both need an external Render Cron Job.
- **`frontend/nginx.conf` compresses and caches; the header inheritance there is a trap.** `gzip on` + `gzip_types` for JS/CSS/JSON/SVG/manifest (do NOT list `text/html` — it is always compressed and nginx warns about the duplicate). `/assets/` gets `Cache-Control: public, max-age=31536000, immutable` (safe because Vite content-hashes those names) plus `try_files $uri =404` so a miss can't fall through to index.html and be served as JS; `location /` gets `no-cache` so index.html and the unhashed files in `public/` revalidate. **The security headers are restated inside both location blocks on purpose**: nginx's `add_header` inheritance is all-or-nothing, so a location containing any `add_header` inherits none of the server-level ones — adding Cache-Control naively silently strips `X-Frame-Options`/CSP/etc. from most of the site. A sixth header must be added in three places.
- **The docker-compose frontend build relies on `VITE_API_URL` being empty, and `src/lib/api.js` must honour that.** `frontend/Dockerfile` declares `ARG VITE_API_URL=` and compose passes `${VITE_API_URL:-}`, because nginx proxies `/api/` same-origin. `api.js` used to fall back to a hardcoded `http://localhost:8000` when the variable was blank, which meant the built SPA told **every viewer's browser to call their own machine** — the stack would look deployed and be entirely non-functional. It now resolves a blank value to `window.location.origin` in a production build (and to `http://localhost:8002` in dev). If you ever rewrite that resolution, this is the case to test.
- **Local dev ports are load-bearing in four places.** Backend: `backend/core/apps.py` patches `runserver`'s default to **8002** (not Django's 8000), and `frontend/index.html`'s CSP `connect-src` must name that exact origin or every API call is blocked before it is sent. Frontend: **5173**, assumed by `backend/.env`'s `CORS_ORIGINS`/`CSRF_TRUSTED_ORIGINS`/`FRONTEND_URL`, three `config/settings.py` defaults, `ci.yml`, and the Google Cloud Console redirect URI. Both mismatches shipped at once and made local dev completely broken while production was fine (production is `https:`, which the CSP's blanket `https:` entry covers).
- **Node 24 everywhere, and it is a hard floor, not a preference.** `ci.yml`'s `node-version` and `frontend/Dockerfile`'s base image are both `24` and must stay in step. The frontend test toolchain **cannot run on Node 20 at all**: `jsdom@30` requires `^22.22.2 || ^24.15.0 || >=26`, and the `undici` it pulls in requires `>=22.19.0`, so on Node 20 the jsdom environment dies with `webidl.util.markAsUncloneable is not a function` before a single test executes. This sat latent for as long as CI never ran the tests — `npm ci` does not enforce `engines`, and lint/typecheck/build are all perfectly happy on 20, so nothing surfaced it. There is no `.nvmrc` or `engines` field, so a contributor on Node 20 will see tests fail locally with that same cryptic error; adding one would be the real fix.
- **`.github/workflows/ci.yml` does not run the frontend tests.** `frontend-ci` runs `npm ci`/`lint`/`typecheck`/`build` only, so `npm test` (vitest, 25 tests) guards nothing automatically.
- `Manual Deploy → Deploy latest commit` and dashboard settings changes (Docker Command, env vars) are the two most common sources of "the code is right but production is wrong" — check the dashboard before assuming a code bug.

## Change log

- 2026-11-28 — Bumped `ci.yml`'s `node-version` and `frontend/Dockerfile`'s base image from 20 to 24 (LTS). Adding `npm test` to CI exposed that the test toolchain had required Node >= 22 for a while; CI's Node 20 could not boot jsdom. The Dockerfile followed so CI and the image stay on one major. **The Dockerfile bump is not build-verified** — `container-scan` only runs Trivy against the Dockerfile, it never builds the image, and no Docker daemon was available locally.
- 2026-11-28 — Added gzip + asset cache headers to `frontend/nginx.conf` (with the `add_header` inheritance trap documented inline), vendor `manualChunks` to `vite.config.js`, and fixed the blank-`VITE_API_URL` fallback in `src/lib/api.js` that broke the docker-compose deployment's API base. Also realigned the local dev ports (frontend back to 5173; `VITE_API_URL` to the 8002 that `core/apps.py` actually serves on). nginx config validated with `crossplane` (nginx's own parser) — `nginx -t` and `curl -I` header checks are still **unverified**, since neither nginx nor a running Docker daemon was available.
- 2026-11-28 — Added `/qa-bot`: a standalone Playwright crawler (`npm run qa` inside that folder, own `package.json`, nothing added to `frontend/package.json`). Crawls every route from `App.jsx` on desktop + mobile, anonymous and per-role, and maps each finding back to the owning source file by parsing `App.jsx` and every `backend/*/urls.py`. It found the CSP/port mismatches above, the `organizer_status` 404 storm, and a malformed fallback SVG. `QA_BROWSER_CHANNEL=chrome` drives an installed Chrome when the Playwright browser download is unavailable.
- 2026-08-28 — Initial memory file seeded from `CLAUDE.md` + `docs/OPERATIONS.md`/`ARCHITECTURE.md`. No code changes made.
