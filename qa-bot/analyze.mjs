#!/usr/bin/env node
/**
 * Turns output/qa-results.json into output/QA_REPORT.md.
 *
 *   node analyze.mjs            (or: npm run analyze)
 *
 * run-qa.mjs calls buildReport() directly at the end of a run, so this script
 * only needs running by hand to re-generate the report from an existing results
 * file — e.g. after editing the fix catalogue below.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectMap } from './lib/project-map.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY_LABEL = {
  critical: 'Critical — blocks a user outright',
  high: 'High — broken behaviour a user will hit',
  medium: 'Medium — degraded experience',
  low: 'Low — worth a look',
  info: 'Info — recorded, not a defect',
};

/**
 * Per-finding-type guidance: what it means, and what to actually change.
 * Deliberately specific to this stack (DRF + SimpleJWT + Vite + React Router)
 * rather than generic advice, since that's the whole value of the report.
 */
const FIX_CATALOGUE = {
  'preflight': {
    why: 'The bot could not reach one half of the stack, so nothing downstream was tested.',
    fix: (f) => f.hint || 'Start the missing service and re-run.',
  },
  'page-error': {
    why: 'An uncaught exception escaped React. The error boundary (src/components/errorboundary.jsx) catches render-time errors and shows a fallback, so a visible crash here means either an event-handler/async error it cannot catch, or a crash inside the boundary itself.',
    fix: () =>
      'Reproduce with the steps above and read the stack trace in `detail`. If it is a `cannot read property of undefined`, the usual cause in this codebase is an API shape assumption — remember `AdminTournamentListView`/`AdminOrganizerListView`/`AdminUserListView` return `{count, next, previous, results}` while the public list endpoints return a bare array (see CLAUDE.md). Guard with optional chaining and a default (`const rows = data?.results ?? data ?? []`).',
  },
  'console-error': {
    why: 'Something logged an error to the console. React logs key warnings, invalid prop types and failed state updates here; the browser logs blocked requests here too.',
    fix: (f) => {
      if (/Content Security Policy|violates the following Content Security/i.test(f.message)) {
        const blocked = f.message.match(/https?:\/\/[^'"\s]+/)?.[0] || 'the API origin';
        return (
          `**The browser blocked this request before it was ever sent**, so no amount of backend or CORS ` +
          `configuration can fix it. The policy is the \`<meta http-equiv="Content-Security-Policy">\` tag in ` +
          `\`frontend/index.html\`, whose \`connect-src\` must list the exact origin the app calls. It currently ` +
          `allows \`'self' https: http://localhost:8002\`, but the app is calling \`${blocked}\` — a different ` +
          `port is a different origin, and plain \`http://\` is not covered by the \`https:\` entry.\n\n` +
          `  Check which port the backend actually listens on before changing the CSP: ` +
          `\`backend/core/apps.py\` patches \`runserver\`'s default port to **8002**, so \`manage.py runserver\` ` +
          `with no argument serves there, not on Django's usual 8000. If that is the case, the CSP is already ` +
          `right and the mismatch is in \`frontend/.env\`'s \`VITE_API_URL\` (and \`frontend/.env.example\`, ` +
          `plus the hardcoded fallback in \`src/lib/api.js\`). Otherwise, add the origin the app really calls ` +
          `to \`connect-src\` in \`frontend/index.html\`. Either way, make the pair agree.\n\n` +
          `  Note this only breaks local HTTP development: in production both origins are \`https:\`, which the ` +
          `existing \`https:\` entry already covers — which is why this can sit unnoticed.`
        );
      }
      return 'Open the route in a browser with DevTools and read the component stack. For "Each child in a list should have a unique key", add a stable `key` from the record id. For "Cannot update a component while rendering", move the state update into `useEffect`. For a 401/403 echoed here, see the matching http-error finding instead.';
    },
  },
  'http-error': {
    why: 'An API request returned 4xx/5xx. A 5xx is a backend defect; a 4xx is usually the frontend sending something the serializer rejects, or a permission class refusing the request.',
    fix: (f) => {
      if (f.status >= 500) {
        return 'A 5xx is a server-side exception. `config/settings.py`\'s LOGGING sends `django.request` tracebacks to the console regardless of DEBUG, so the traceback is in the `runserver` output — start there. Per docs/ERROR_HANDLING.md, a bare Python exception (KeyError/AttributeError) is NOT converted to a JSON error response, so the client sees a non-JSON 500 body.';
      }
      if (f.status === 401) {
        return 'Unauthenticated. `src/lib/api.js` refreshes the access token once on a 401 via `/api/auth/token/refresh/` using the httpOnly `esp_refresh` cookie. If this repeats, the refresh cookie is missing or not being sent — check `core/cookies.py`\'s SameSite/path settings (it is path-scoped to `/api/auth/`) and that the frontend origin matches `CORS_ORIGINS`.';
      }
      if (f.status === 403) {
        return 'Permission denied. Find the view\'s `permission_classes`: this codebase gates object access with `IsTournamentStaffOrAdmin` / `IsPublicOrOwner` / `IsApprovedOrganizer` / `IsPublicOrTournamentStakeholder`. A 403 the UI did not expect usually means the page offered an action the role cannot perform — hide the control rather than letting the request fail.';
      }
      if (f.status === 404) {
        return 'Not found. Either the id does not exist (seed data gap) or the endpoint path is wrong. Confirm the path against the app\'s `urls.py` named below.';
      }
      return 'Read the response body in `detail`. DRF validation errors come back as `{field: ["reason"]}` with no `detail` wrapper — `src/lib/api.js` flattens that into one message, so the field name is the clue to which serializer rejected it.';
    },
  },
  'request-failed': {
    why: 'The request never completed — DNS, connection refused, CORS preflight rejection, or a TLS problem. The browser surfaces all of these the same way.',
    fix: () =>
      'If the backend is up, suspect CORS: `django-cors-headers` must list the frontend origin in `CORS_ORIGINS` (set in `backend/.env`, read by `config/settings.py`). The frontend dev server is on port 5173 (vite.config.js), so `http://localhost:5173` must be allowed. For a cookie-bearing request, `CORS_ALLOW_CREDENTIALS` must also be true or the refresh cookie is dropped silently.',
  },
  'slow-request': {
    why: 'An API call exceeded the slow threshold. Per docs/SCALABILITY.md this stack runs a single worker with no task queue, so every external call (Brevo, Cloudinary, Groq, Chroma) blocks the request that triggered it.',
    fix: () =>
      'Check whether the endpoint calls an external service inline. If so, that latency is architectural (documented in docs/OPERATIONS.md), not a bug. If it is pure ORM work, look for a missing `select_related`/`prefetch_related` — `TournamentListView` already annotates `teams_count` for exactly this reason.',
  },
  'websocket-error': {
    why: 'A WebSocket failed.',
    fix: () =>
      'Note that this project has no WebSocket layer today: there is no `channels` in INSTALLED_APPS or requirements.txt, `config/asgi.py` is a plain `get_asgi_application()`, and the frontend contains no `ws://`/`WebSocket` usage. A finding here means something new was added — wire up Channels and an ASGI routing module, and run under an ASGI server (the Dockerfile currently runs gunicorn/WSGI).',
  },
  'websocket-closed': {
    why: 'A WebSocket closed while its page was still open.',
    fix: () => 'See websocket-error above — no WebSocket layer exists in this project yet.',
  },
  'broken-image': {
    why: 'An `<img>` finished loading with naturalWidth === 0, i.e. the bytes never arrived or were not a decodable image.',
    fix: () =>
      'Card images fall back to the bundled `src/assets/image-fallback.svg` via `onError`, so a broken image here means either the fallback itself failed or the element has no handler. For an uploaded image, check it is served from the right place: public files (game logos, tournament covers) come from MEDIA_ROOT through the two explicit routes in `config/urls.py`, while sensitive documents only resolve through the permission-checked `secure_media_view`.',
  },
  'horizontal-overflow': {
    why: 'The document is wider than the viewport, so the page scrolls sideways. On mobile this is a visible defect.',
    fix: () =>
      'Find the offending element with `document.querySelectorAll("*")` filtered on `el.scrollWidth > document.documentElement.clientWidth`. In this codebase the usual causes are a wide table (wrap it in `overflow-x-auto`, as the roster table already does), a `w-[Npx]` fixed width, or a long unbroken string (add `break-words`/`truncate`).',
  },
  'blank-view': {
    why: 'The route rendered nothing. Either the lazy chunk failed to load, a guard redirected to an empty state, or the component threw before painting.',
    fix: () =>
      'Check the matching page-error/console-error finding for the same route. A blank authenticated route with no error is usually a route guard: `ProtectedRoute`/`AdminRoute`/`OrganizerOrAdminRoute` (src/lib/*route.jsx) redirect rather than render when the session or role does not qualify.',
  },
  'navigation-error': {
    why: 'The browser could not load the URL at all.',
    fix: () =>
      'If every route fails, the dev server is down or on another port. If one fails, check it exists in `src/App.jsx`\'s `<Routes>` — anything unmatched renders `PageNotFound` rather than erroring, so a hard navigation failure points at the server, not the router.',
  },
  'unresponsive-control': {
    why: 'A click produced no DOM change, no navigation and no request within 450ms.',
    fix: () =>
      'Often a false positive: a control whose effect is off-screen, purely visual (CSS-only), or slower than the sample window trips this. Verify by hand before changing anything. If it is real, check the handler is actually bound and not shadowed by an overlay.',
  },
  'auth-failure': {
    why: 'The bot could not log in, so every authenticated route went untested.',
    fix: (f, all = []) => {
      // A login that fails while every request is CSP-blocked is a symptom, not
      // the cause — say so rather than sending the reader after credentials.
      if (all.some((g) => /Content Security Policy/i.test(g.message || ''))) {
        return (
          'This is almost certainly a **symptom of the Content Security Policy finding above**, not a ' +
          'credentials problem: the login POST to `/api/auth/login/` is blocked by `connect-src` before it ' +
          'leaves the browser, so the form can never succeed and the page stays on `/login` with no error to ' +
          'show. Fix the CSP/API-origin mismatch first, then re-run — only if login still fails is the advice ' +
          'below relevant.'
        );
      }
      return (
        'Confirm the credentials in QA_EMAIL/QA_PASSWORD belong to a verified user. Signup in this app is ' +
        'two-step: `RegisterView` creates a `PendingRegistration` and only `POST /api/auth/verify-email/` with ' +
        'the OTP creates the real `User` (docs/SECURITY.md). A user created straight in the DB with ' +
        '`create_user` works too. Note login is throttled at 10/min (`config/settings.py` ' +
        'DEFAULT_THROTTLE_RATES), so repeated runs can hit a 429.'
      );
    },
  },
  'console-resource-echo': {
    why: 'The browser logs its own entry for every failed request. It duplicates the matching http-error finding, which carries the method, path and response body, so it is recorded at info rather than counted as a defect.',
    fix: () => 'Nothing to fix here — act on the corresponding http-error finding instead.',
  },
  'redirect': {
    why: 'The route redirected. For an anonymous pass this is the route guards working as designed.',
    fix: () => 'No action needed unless an authenticated pass was redirected away from a route that role should reach.',
  },
  'skipped-destructive': {
    why: 'A control matched the destructive pattern (delete/cancel/pay/logout/...) and was never clicked.',
    fix: () => 'Nothing to fix. Exercise these by hand, or against a disposable database.',
  },
  'skipped-write': {
    why: 'A form submit was skipped because write mode is off.',
    fix: () => 'Re-run with QA_ALLOW_WRITES=1 against a disposable database to exercise these.',
  },
};

function severityRank(s) {
  const i = SEVERITY_ORDER.indexOf(s);
  return i === -1 ? SEVERITY_ORDER.length : i;
}

/** Groups identical findings seen on several routes/viewports into one entry. */
function groupFindings(findings) {
  const groups = new Map();
  for (const f of findings) {
    const key = [f.type, f.message.replace(/\d+/g, 'N')].join('|');
    if (!groups.has(key)) groups.set(key, { ...f, occurrences: [] });
    groups.get(key).occurrences.push({
      route: f.route,
      viewport: f.viewport,
      status: f.status,
      apiPath: f.apiPath,
      screenshot: f.screenshot,
      detail: f.detail,
    });
  }
  return [...groups.values()].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || b.occurrences.length - a.occurrences.length,
  );
}

function suspectedSources(group, projectMap) {
  const sources = new Set();
  for (const occ of group.occurrences) {
    if (occ.route) {
      const match = projectMap.forUrlPath(occ.route);
      if (match?.file) sources.add(`\`frontend/${match.file}.jsx\` (route \`${match.pattern}\` → \`<${match.component}>\`)`);
    }
    const apiPath = occ.apiPath || group.apiPath;
    if (apiPath) {
      const match = projectMap.forApiPath(apiPath);
      if (match) {
        sources.add(`\`${match.viewFile}\` → \`${match.handler}\` (routed in \`${match.file}\`)`);
      }
    }
  }
  return [...sources];
}

function reproSteps(group) {
  const first = group.occurrences[0];
  const steps = [];
  if (first.viewport) steps.push(`Open a ${first.viewport} viewport (${first.viewport === 'mobile' ? '390x844' : '1440x900'}).`);
  if (group.type === 'auth-failure' || first.route === '/login') {
    steps.push('Go to `/login` and sign in with the QA credentials.');
  } else if (group.severity !== 'info') {
    steps.push('Sign in if the route is behind a guard.');
  }
  if (first.route) steps.push(`Navigate to \`${first.route}\`.`);
  if (group.type === 'unresponsive-control') steps.push('Click the control named in the finding.');
  if (group.type === 'horizontal-overflow') steps.push('Try to scroll the page sideways.');
  if (group.apiPath) steps.push(`Watch the network request to \`${group.apiPath}\`.`);
  return steps;
}

export function buildReport(results, { repoRoot }) {
  const projectMap = createProjectMap({ repoRoot });
  const { meta, stats, findings } = results;
  const groups = groupFindings(findings);
  const real = groups.filter((g) => g.severity !== 'info');
  const count = (s) => findings.filter((f) => f.severity === s).length;

  const lines = [];
  const p = (s = '') => lines.push(s);

  p('# QA Report — Esports Pakistan (React + Django)');
  p();
  p(`Generated: ${meta.generatedAt}`);
  p(`Frontend: ${meta.frontendUrl} · Backend: ${meta.backendUrl}`);
  p(`Viewports: ${meta.viewports.join(' · ')}`);
  p();

  p('## Executive summary');
  p();
  p('| Metric | Value |');
  p('|---|---|');
  p(`| Routes visited (incl. repeats per viewport/role) | ${stats.routesVisited} |`);
  p(`| Routes clean / with findings | ${stats.pass} / ${stats.fail} |`);
  p(`| Interactions exercised | ${stats.interactions} |`);
  p(`| Controls skipped as unsafe | ${stats.skipped} |`);
  p(`| API calls observed | ${stats.apiCalls} |`);
  p(`| Critical / High / Medium / Low | ${count('critical')} / ${count('high')} / ${count('medium')} / ${count('low')} |`);
  p(`| Authenticated passes | ${meta.authenticatedPasses.length ? meta.authenticatedPasses.join(', ') : '**none — no credentials provided**'} |`);
  p(`| Write mode | ${meta.writeMode ? 'enabled' : 'read-only (form submits skipped)'} |`);
  p();

  if (!meta.credentialsProvided.user && !meta.credentialsProvided.admin) {
    p('> **Coverage gap:** no `QA_EMAIL`/`QA_PASSWORD` were provided, so every route behind');
    p('> `ProtectedRoute`, `OrganizerOrAdminRoute` or `AdminRoute` was only seen as an anonymous');
    p('> visitor being redirected. Most of this app is behind a guard — treat this run as a');
    p('> public-surface check only.');
    p();
  }

  if (!meta.websocketsObserved.length) {
    p('**WebSockets:** none observed, and none exist to observe — there is no `channels` entry in');
    p('`INSTALLED_APPS` or `requirements.txt`, `config/asgi.py` is a plain `get_asgi_application()`,');
    p('and the frontend has no `WebSocket`/`ws://` usage. The bot monitors them so the check stays');
    p('valid if real-time is added later; it was not exercised here because there is nothing to exercise.');
    p();
  }

  const blockers = groups.filter((g) => g.severity === 'critical');
  p('### Critical blockers');
  p();
  if (!blockers.length) {
    p('None.');
  } else {
    for (const b of blockers) {
      p(`- **${b.message}** — ${b.occurrences.length} occurrence(s), first on \`${b.occurrences[0].route || 'preflight'}\``);
    }
  }
  p();

  p('## Findings');
  p();
  if (!real.length) {
    p('No defects recorded at Critical, High, Medium or Low severity.');
    p();
  }

  let n = 0;
  for (const severity of SEVERITY_ORDER) {
    const inTier = groups.filter((g) => g.severity === severity);
    if (!inTier.length) continue;
    if (severity === 'info') {
      p('## Informational');
      p();
      p('Recorded for completeness — not defects.');
      p();
      for (const g of inTier) {
        p(`- \`${g.type}\` × ${g.occurrences.length} — ${g.message}`);
      }
      p();
      continue;
    }

    p(`## ${SEVERITY_LABEL[severity]}`);
    p();
    for (const g of inTier) {
      n += 1;
      const guidance = FIX_CATALOGUE[g.type] || { why: 'Uncategorised finding.', fix: () => 'Investigate manually.' };
      p(`### ${n}. ${g.message}`);
      p();
      p(`- **Type:** \`${g.type}\` · **Severity:** ${severity} · **Occurrences:** ${g.occurrences.length}`);

      const where = g.occurrences
        .map((o) => `\`${o.route || 'n/a'}\`${o.viewport ? ` (${o.viewport})` : ''}`)
        .filter((v, i, a) => a.indexOf(v) === i)
        .slice(0, 8)
        .join(', ');
      p(`- **Where:** ${where}`);
      if (g.apiPath) p(`- **API endpoint:** \`${g.method || 'GET'} ${g.apiPath}\`${g.status ? ` → ${g.status}` : ''}`);
      if (g.failure) p(`- **Network failure:** \`${g.failure}\``);
      if (g.durationMs) p(`- **Duration:** ${g.durationMs}ms`);

      const sources = suspectedSources(g, projectMap);
      if (sources.length) {
        p('- **Suspected source:**');
        for (const s of sources.slice(0, 6)) p(`  - ${s}`);
      }

      p('- **Reproduce:**');
      reproSteps(g).forEach((s, i) => p(`  ${i + 1}. ${s}`));

      const shots = g.occurrences.map((o) => o.screenshot).filter(Boolean);
      if (shots.length) p(`- **Screenshot:** \`output/${shots[0]}\``);

      if (g.detail) {
        p('- **Error / response detail:**');
        p();
        p('  ```');
        for (const line of String(g.detail).split('\n').slice(0, 12)) p(`  ${line}`);
        p('  ```');
      }

      p(`- **Why this happens:** ${guidance.why}`);
      p(`- **Proposed fix:** ${guidance.fix(g, groups)}`);
      p();
    }
  }

  p('## How this run was configured');
  p();
  p('```');
  p(`QA_FRONTEND_URL = ${meta.frontendUrl}`);
  p(`QA_BACKEND_URL  = ${meta.backendUrl}`);
  p(`QA_EMAIL        = ${meta.credentialsProvided.user ? '(provided)' : '(not set)'}`);
  p(`QA_ADMIN_EMAIL  = ${meta.credentialsProvided.admin ? '(provided)' : '(not set)'}`);
  p(`QA_ALLOW_WRITES = ${meta.writeMode ? '1' : '0'}`);
  p(`max pages/pass  = ${meta.config.maxPages}`);
  p(`slow threshold  = ${meta.config.slowRequestMs}ms`);
  p('```');
  p();
  p('Raw findings, including every occurrence and the full project route map: `output/qa-results.json`.');
  p();
  p('_No fixes have been applied. This report only describes what was observed._');

  return lines.join('\n');
}

// Standalone use: re-render the report from an existing results file.
if (import.meta.url === `file://${process.argv[1]}`) {
  const resultsPath = path.join(HERE, 'output', 'qa-results.json');
  if (!fs.existsSync(resultsPath)) {
    console.error(`No results at ${resultsPath}. Run \`npm run qa\` first.`);
    process.exit(1);
  }
  const results = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
  const report = buildReport(results, { repoRoot: path.resolve(HERE, '..') });
  const out = path.join(HERE, 'output', 'QA_REPORT.md');
  fs.writeFileSync(out, report);
  console.log(`Wrote ${out}`);
}
