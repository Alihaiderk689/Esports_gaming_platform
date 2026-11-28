#!/usr/bin/env node
/**
 * End-to-end QA crawler for the Esports Pakistan React + Django stack.
 *
 *   node run-qa.mjs          (or: npm run qa)
 *
 * Drives a real Chromium against the running dev/preview frontend, exercises
 * every route it can reach on desktop and mobile, and records every console
 * error, uncaught exception, failed/slow API call, broken image, layout overflow
 * and dead interaction it sees. Raw findings land in output/qa-results.json;
 * analyze.mjs turns them into output/QA_REPORT.md.
 *
 * Reads nothing secret: credentials come from the environment only, and are
 * never written to the results file or the report (see redact()).
 *
 * WRITE SAFETY. By default the bot fills forms but submits only ones it judges
 * read-only (search/filter). Anything that would create or mutate data needs
 * QA_ALLOW_WRITES=1, and anything matching DESTRUCTIVE_RE is never clicked at
 * all — it's recorded as skipped instead. This is deliberately conservative:
 * the natural target for this bot is a developer's own dev database.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectMap } from './lib/project-map.mjs';
import { buildReport } from './analyze.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const OUT_DIR = path.join(HERE, 'output');
const SHOT_DIR = path.join(OUT_DIR, 'screenshots');

const CONFIG = {
  // vite.config.js pins the dev server to 5173 (Vite's default), which is also
  // what backend/.env's CORS_ORIGINS and the Google OAuth redirect URI expect.
  frontendUrl: (process.env.QA_FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, ''),
  // backend/core/apps.py patches `runserver`'s default port to 8002, so that —
  // not Django's usual 8000 — is where the backend listens with no port argument.
  backendUrl: (process.env.QA_BACKEND_URL || 'http://localhost:8002').replace(/\/$/, ''),
  email: process.env.QA_EMAIL || '',
  password: process.env.QA_PASSWORD || '',
  adminEmail: process.env.QA_ADMIN_EMAIL || '',
  adminPassword: process.env.QA_ADMIN_PASSWORD || '',
  allowWrites: process.env.QA_ALLOW_WRITES === '1',
  headless: process.env.QA_HEADFUL !== '1',
  // Which browser binary to drive. Empty means Playwright's own bundled Chromium
  // (what `npm run install-browser` fetches). Set QA_BROWSER_CHANNEL=chrome to
  // drive an already-installed Google Chrome instead — useful on a machine where
  // the ~200 MB Playwright download is slow, blocked, or unnecessary because
  // Chrome is already there. 'msedge' works the same way.
  browserChannel: process.env.QA_BROWSER_CHANNEL || '',
  maxPages: Number(process.env.QA_MAX_PAGES || 60),
  navTimeout: Number(process.env.QA_NAV_TIMEOUT || 20000),
  settleMs: Number(process.env.QA_SETTLE_MS || 1200),
  slowRequestMs: Number(process.env.QA_SLOW_MS || 2000),
  maxInteractionsPerPage: Number(process.env.QA_MAX_INTERACTIONS || 8),
};

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false },
  { name: 'mobile', width: 390, height: 844, isMobile: true },
];

/** Never clicked. Anything that deletes, pays, resolves, or ends a session. */
const DESTRUCTIVE_RE =
  /\b(delete|remove|destroy|disqualify|reject|revoke|deactivate|withdraw|unpublish|cancel|escalate|resolve|dismiss|pay|payment|checkout|purchase|subscribe|logout|log out|sign out|reset)\b/i;

/** Treated as read-only, so submitting them is safe even without QA_ALLOW_WRITES. */
const READONLY_FORM_RE = /\b(search|filter|query|find|lookup)\b/i;

const findings = [];
const stats = { routesVisited: 0, interactions: 0, skipped: 0, apiCalls: 0, pass: 0, fail: 0 };
const seenFindingKeys = new Set();

const secrets = [CONFIG.password, CONFIG.adminPassword].filter(Boolean);
/** Keeps credentials out of every artifact, even when echoed by an error string. */
function redact(text) {
  let out = String(text ?? '');
  for (const secret of secrets) out = out.split(secret).join('«redacted»');
  return out;
}

function addFinding(finding) {
  const f = {
    ...finding,
    message: redact(finding.message),
    detail: finding.detail ? redact(finding.detail) : undefined,
  };
  // One entry per (type, message, route, viewport): a console error that fires on
  // every page would otherwise bury everything else.
  const key = [f.type, f.message, f.route, f.viewport].join('|');
  if (seenFindingKeys.has(key)) return;
  seenFindingKeys.add(key);
  findings.push(f);
}

const log = (...args) => console.log(...args);

/* ------------------------------------------------------------------ preflight */

async function probe(url, label) {
  const started = Date.now();
  try {
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const ms = Date.now() - started;
    log(`  ${res.ok || res.status < 400 ? 'OK  ' : 'FAIL'} ${label.padEnd(18)} ${url}  -> ${res.status} (${ms}ms)`);
    return { ok: res.status < 400, status: res.status, ms };
  } catch (err) {
    log(`  FAIL ${label.padEnd(18)} ${url}  -> ${err.message}`);
    return { ok: false, status: 0, error: err.message };
  }
}

async function preflight() {
  log('\nReachability');
  log(`  frontend base : ${CONFIG.frontendUrl}`);
  log(`  backend base  : ${CONFIG.backendUrl}`);
  const frontend = await probe(CONFIG.frontendUrl, 'frontend');
  // core/urls.py exposes the same view at both paths.
  let backend = await probe(`${CONFIG.backendUrl}/api/health/`, 'backend health');
  if (!backend.ok) backend = await probe(`${CONFIG.backendUrl}/api/core/health/`, 'backend health alt');
  const api = await probe(`${CONFIG.backendUrl}/api/games/`, 'backend API');

  if (!frontend.ok) {
    addFinding({
      type: 'preflight',
      severity: 'critical',
      message: `Frontend not reachable at ${CONFIG.frontendUrl}`,
      detail: frontend.error || `HTTP ${frontend.status}`,
      hint: 'Start it with: cd frontend && npm run dev  (vite.config.js pins port 5173)',
    });
  }
  if (!backend.ok) {
    addFinding({
      type: 'preflight',
      severity: 'critical',
      message: `Backend not reachable at ${CONFIG.backendUrl}`,
      detail: backend.error || `HTTP ${backend.status}`,
      hint: 'Start it with: cd backend && python manage.py runserver  (defaults to 8002 — see core/apps.py)',
    });
  }
  return { frontend, backend, api };
}

/* ----------------------------------------------------------------- page setup */

function attachListeners(page, ctx) {
  const inflight = new Map();

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();

    // The browser writes its own console entry for every failed request
    // ("Failed to load resource: the server responded with a status of 404"),
    // which carries no method, path or response body — the `response` handler
    // below records all of that as a far more useful `http-error`. Counting both
    // double-counted every failing request and, worse, inflated the High tier
    // with entries nobody can act on: no application code emitted them, and no
    // client-side catch can suppress them. Kept at `info` rather than dropped so
    // a request the response handler somehow missed still leaves a trace.
    const resourceEcho = text.match(/Failed to load resource.*status of (\d{3})/i);
    if (resourceEcho) {
      addFinding({
        type: 'console-resource-echo',
        severity: 'info',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `Browser logged a failed request (HTTP ${resourceEcho[1]}) — see the http-error finding for the same request`,
        detail: text.slice(0, 500),
        status: Number(resourceEcho[1]),
      });
      return;
    }

    // React's dev build logs the full component stack as a second arg; the first
    // line is the actionable part.
    addFinding({
      type: 'console-error',
      severity: 'high',
      route: ctx.route,
      viewport: ctx.viewport,
      message: text.split('\n')[0].slice(0, 400),
      detail: text.slice(0, 2000),
      location: msg.location()?.url || null,
    });
  });

  page.on('pageerror', (err) => {
    addFinding({
      type: 'page-error',
      severity: 'critical',
      route: ctx.route,
      viewport: ctx.viewport,
      message: `Uncaught ${err.name || 'Error'}: ${err.message}`.slice(0, 400),
      detail: (err.stack || '').slice(0, 2000),
    });
  });

  page.on('request', (req) => inflight.set(req, Date.now()));

  page.on('requestfailed', (req) => {
    const failure = req.failure()?.errorText || 'unknown';
    // Playwright reports a cancelled navigation as a failure; not a defect.
    if (/ERR_ABORTED|net::ERR_ABORTED/.test(failure)) return;
    const isCors = /ERR_FAILED|ERR_BLOCKED|ERR_CERT|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/.test(failure);
    addFinding({
      type: 'request-failed',
      severity: req.url().startsWith(CONFIG.backendUrl) ? 'critical' : 'high',
      route: ctx.route,
      viewport: ctx.viewport,
      message: `${req.method()} ${req.url()} failed: ${failure}`,
      apiPath: apiPathOf(req.url()),
      method: req.method(),
      failure,
      isNetworkOrCors: isCors,
    });
  });

  page.on('response', async (res) => {
    const req = res.request();
    const started = inflight.get(req);
    inflight.delete(req);
    const ms = started ? Date.now() - started : null;
    const url = res.url();
    const apiPath = apiPathOf(url);
    if (apiPath) stats.apiCalls += 1;

    if (res.status() >= 400) {
      let body = '';
      try {
        body = (await res.text()).slice(0, 600);
      } catch {
        body = '(body unavailable)';
      }
      // A 401 on /api/auth/me/ with no credentials configured is the app
      // correctly reporting "not logged in", not a defect.
      const expectedUnauth =
        res.status() === 401 && !ctx.authenticated && /\/api\/auth\/(me|token\/refresh)\//.test(url);
      addFinding({
        type: 'http-error',
        severity: expectedUnauth ? 'info' : res.status() >= 500 ? 'critical' : 'high',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `${req.method()} ${apiPath || url} -> ${res.status()} ${res.statusText()}`,
        apiPath,
        method: req.method(),
        status: res.status(),
        detail: body,
        expectedUnauth,
      });
    } else if (ms !== null && ms > CONFIG.slowRequestMs && apiPath) {
      addFinding({
        type: 'slow-request',
        severity: 'medium',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `${req.method()} ${apiPath} took ${ms}ms (> ${CONFIG.slowRequestMs}ms)`,
        apiPath,
        method: req.method(),
        durationMs: ms,
      });
    }
  });

  // Kept even though this project has no WebSockets today (no channels in
  // INSTALLED_APPS, no ws:// in the frontend) so the bot stays reusable — and so
  // the report can state that absence as a fact rather than an assumption.
  page.on('websocket', (ws) => {
    ctx.websockets.push(ws.url());
    ws.on('socketerror', (err) =>
      addFinding({
        type: 'websocket-error',
        severity: 'critical',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `WebSocket error on ${ws.url()}: ${err}`,
      }),
    );
    ws.on('close', () => {
      if (!ctx.closingDown) {
        addFinding({
          type: 'websocket-closed',
          severity: 'medium',
          route: ctx.route,
          viewport: ctx.viewport,
          message: `WebSocket closed while the page was still open: ${ws.url()}`,
        });
      }
    });
  });
}

function apiPathOf(url) {
  try {
    const u = new URL(url);
    return u.pathname.startsWith('/api/') ? u.pathname : null;
  } catch {
    return null;
  }
}

async function screenshot(page, label) {
  const name = `${label.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 110)}.png`;
  const file = path.join(SHOT_DIR, name);
  try {
    await page.screenshot({ path: file, fullPage: false });
    return path.relative(OUT_DIR, file);
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------- page checks */

async function runPageChecks(page, ctx) {
  const result = await page.evaluate(() => {
    const imgs = [...document.querySelectorAll('img')];
    return {
      brokenImages: imgs
        .filter((img) => img.complete && img.naturalWidth === 0)
        .map((img) => ({ src: img.currentSrc || img.src || '(no src)', alt: img.alt || '' }))
        .slice(0, 15),
      imageCount: imgs.length,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      bodyTextLength: (document.body?.innerText || '').trim().length,
      rootChildren: document.getElementById('root')?.children.length ?? 0,
      title: document.title,
    };
  });

  for (const img of result.brokenImages) {
    addFinding({
      type: 'broken-image',
      severity: 'medium',
      route: ctx.route,
      viewport: ctx.viewport,
      message: `Broken image (naturalWidth === 0): ${img.src.slice(0, 200)}`,
      detail: `alt="${img.alt}"`,
    });
  }

  // 2px of slack: subpixel rounding on scaled layouts trips an exact comparison.
  if (result.scrollWidth > result.innerWidth + 2) {
    addFinding({
      type: 'horizontal-overflow',
      severity: ctx.viewport === 'mobile' ? 'high' : 'medium',
      route: ctx.route,
      viewport: ctx.viewport,
      message: `Horizontal overflow: scrollWidth ${result.scrollWidth} > innerWidth ${result.innerWidth}`,
      detail: `Overflow of ${result.scrollWidth - result.innerWidth}px causes sideways scrolling.`,
      screenshot: await screenshot(page, `overflow_${ctx.viewport}_${ctx.route}`),
    });
  }

  if (result.rootChildren === 0 || result.bodyTextLength < 20) {
    addFinding({
      type: 'blank-view',
      severity: 'critical',
      route: ctx.route,
      viewport: ctx.viewport,
      message: `Blank or crashed view (root children: ${result.rootChildren}, visible text: ${result.bodyTextLength} chars)`,
      screenshot: await screenshot(page, `blank_${ctx.viewport}_${ctx.route}`),
    });
    return false;
  }
  return true;
}

/* -------------------------------------------------------------- interactions */

async function fillValue(el, page) {
  const info = await el.evaluate((node) => ({
    tag: node.tagName.toLowerCase(),
    type: (node.getAttribute('type') || 'text').toLowerCase(),
    name: node.getAttribute('name') || '',
    placeholder: node.getAttribute('placeholder') || '',
  }));
  if (info.tag === 'select') {
    const values = await el.evaluate((node) =>
      [...node.options].map((o) => o.value).filter((v) => v !== ''),
    );
    if (values.length) await el.selectOption(values[0]).catch(() => {});
    return info;
  }
  if (['file', 'hidden', 'checkbox', 'radio', 'submit', 'button', 'image'].includes(info.type)) return info;

  const future = new Date(Date.now() + 14 * 864e5);
  const byType = {
    email: process.env.QA_FORM_EMAIL || 'qa-bot@example.test',
    password: 'QaBot!Passw0rd1',
    tel: '+923001234567',
    number: '8',
    url: 'https://example.com',
    date: future.toISOString().slice(0, 10),
    'datetime-local': future.toISOString().slice(0, 16),
    time: '18:30',
  };
  const value = byType[info.type] ?? (info.tag === 'textarea' ? 'QA bot test input' : 'qa');
  await el.fill(value, { timeout: 3000 }).catch(() => {});
  return info;
}

async function describe(el) {
  return el
    .evaluate((node) => {
      const text = (node.innerText || node.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      return {
        text,
        label: node.getAttribute('aria-label') || '',
        href: node.getAttribute('href') || '',
        tag: node.tagName.toLowerCase(),
        type: node.getAttribute('type') || '',
        disabled: node.disabled === true || node.getAttribute('aria-disabled') === 'true',
      };
    })
    .catch(() => null);
}

async function exerciseInteractions(page, ctx) {
  // Buttons and role-based controls only — plain anchors are covered by the crawl.
  const candidates = await page
    .locator('button:visible, [role="tab"]:visible, [role="button"]:visible, summary:visible')
    .all()
    .catch(() => []);

  let used = 0;
  for (const el of candidates) {
    if (used >= CONFIG.maxInteractionsPerPage) break;
    const info = await describe(el);
    if (!info || info.disabled) continue;

    const label = `${info.text} ${info.label} ${info.type}`.trim();
    if (DESTRUCTIVE_RE.test(label)) {
      stats.skipped += 1;
      addFinding({
        type: 'skipped-destructive',
        severity: 'info',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `Skipped potentially destructive control: "${info.text || info.label || info.type}"`,
      });
      continue;
    }
    if (info.type === 'submit' && !CONFIG.allowWrites && !READONLY_FORM_RE.test(label)) {
      stats.skipped += 1;
      addFinding({
        type: 'skipped-write',
        severity: 'info',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `Skipped form submit "${info.text || 'submit'}" (set QA_ALLOW_WRITES=1 to exercise it)`,
      });
      continue;
    }

    // Snapshot enough state to tell "nothing happened" from "something happened".
    const before = await page.evaluate(() => ({
      url: location.href,
      html: document.body.innerHTML.length,
      nodes: document.querySelectorAll('*').length,
    }));

    try {
      await el.click({ timeout: 2500, trial: false });
      used += 1;
      stats.interactions += 1;
    } catch {
      continue; // detached/covered element — not a defect worth reporting
    }

    await page.waitForTimeout(450);
    const after = await page
      .evaluate(() => ({
        url: location.href,
        html: document.body.innerHTML.length,
        nodes: document.querySelectorAll('*').length,
      }))
      .catch(() => null);

    if (
      after &&
      after.url === before.url &&
      after.html === before.html &&
      after.nodes === before.nodes
    ) {
      addFinding({
        type: 'unresponsive-control',
        severity: 'low',
        route: ctx.route,
        viewport: ctx.viewport,
        message: `Control "${info.text || info.label || info.tag}" produced no visible change, navigation or request`,
        detail:
          'Heuristic: DOM size, node count and URL were all identical 450ms after the click. ' +
          'A control whose only effect is off-screen or purely visual can trip this — verify by hand.',
      });
    }

    // Close whatever opened so the next interaction starts from a clean page.
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(150);
    if (after && after.url !== before.url) {
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: CONFIG.navTimeout }).catch(() => {});
      await page.waitForTimeout(300);
    }
  }

  // Forms: always fill (that exercises client-side validation), submit only when safe.
  const forms = await page.locator('form:visible').all().catch(() => []);
  for (const form of forms.slice(0, 3)) {
    const fields = await form.locator('input:visible, textarea:visible, select:visible').all().catch(() => []);
    for (const field of fields.slice(0, 10)) await fillValue(field, page);
  }
}

/* ------------------------------------------------------------------- crawling */

async function visit(page, ctx, routePath) {
  const url = `${CONFIG.frontendUrl}${routePath}`;
  ctx.route = routePath;
  const started = Date.now();

  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: CONFIG.navTimeout });
    if (res && res.status() >= 400) {
      addFinding({
        type: 'navigation-error',
        severity: 'critical',
        route: routePath,
        viewport: ctx.viewport,
        message: `Navigation to ${routePath} returned HTTP ${res.status()}`,
      });
    }
  } catch (err) {
    addFinding({
      type: 'navigation-error',
      severity: 'critical',
      route: routePath,
      viewport: ctx.viewport,
      message: `Navigation to ${routePath} failed: ${err.message.split('\n')[0]}`,
      screenshot: await screenshot(page, `navfail_${ctx.viewport}_${routePath}`),
    });
    stats.fail += 1;
    return [];
  }

  await page.waitForTimeout(CONFIG.settleMs);
  stats.routesVisited += 1;

  const beforeCount = findings.length;
  const rendered = await runPageChecks(page, ctx);
  if (rendered) await exerciseInteractions(page, ctx);

  const landedOn = new URL(page.url()).pathname;
  if (landedOn !== routePath && landedOn !== `${routePath}/`) {
    addFinding({
      type: 'redirect',
      severity: 'info',
      route: routePath,
      viewport: ctx.viewport,
      message: `${routePath} redirected to ${landedOn}${ctx.authenticated ? '' : ' (unauthenticated — a route guard, most likely)'}`,
    });
  }

  const newProblems = findings
    .slice(beforeCount)
    .filter((f) => f.severity !== 'info' && f.route === routePath);
  if (newProblems.length) {
    stats.fail += 1;
    const shot = await screenshot(page, `issue_${ctx.viewport}_${routePath}`);
    for (const f of newProblems) if (!f.screenshot) f.screenshot = shot;
  } else {
    stats.pass += 1;
  }

  log(
    `  ${newProblems.length ? 'FAIL' : 'ok  '} [${ctx.viewport}] ${routePath}` +
      `  (${Date.now() - started}ms${newProblems.length ? `, ${newProblems.length} issue(s)` : ''})`,
  );

  // Internal links for the crawl frontier.
  return page
    .evaluate(
      (origin) =>
        [...document.querySelectorAll('a[href]')]
          .map((a) => a.getAttribute('href'))
          .filter((h) => h && !/^(https?:|mailto:|tel:|#)/i.test(h))
          .concat(
            [...document.querySelectorAll('a[href]')]
              .map((a) => a.href)
              .filter((h) => h.startsWith(origin))
              .map((h) => new URL(h).pathname),
          ),
      CONFIG.frontendUrl,
    )
    .catch(() => []);
}

/* ------------------------------------------------------------------ auth flow */

async function login(page, ctx, email, password, label) {
  log(`\nAuthenticating as ${label} (${email.replace(/(.{2}).*(@.*)/, '$1***$2')})`);
  await page.goto(`${CONFIG.frontendUrl}/login`, { waitUntil: 'domcontentloaded', timeout: CONFIG.navTimeout });
  await page.waitForTimeout(800);

  try {
    await page.locator('input[type="email"]').first().fill(email, { timeout: 5000 });
    await page.locator('input[type="password"]').first().fill(password, { timeout: 5000 });
    await page.locator('form button[type="submit"]').first().click({ timeout: 5000 });
  } catch (err) {
    addFinding({
      type: 'auth-failure',
      severity: 'critical',
      route: '/login',
      viewport: ctx.viewport,
      message: `Could not drive the login form as ${label}: ${err.message.split('\n')[0]}`,
      detail: 'Expected input[type=email], input[type=password] and a form submit button on /login.',
      screenshot: await screenshot(page, `login_form_${label}`),
    });
    return false;
  }

  // The app bounces to a role-appropriate page on success (routeAfterLogin.js).
  await page.waitForTimeout(2500);
  const landed = new URL(page.url()).pathname;
  const ok = landed !== '/login';
  if (!ok) {
    const visibleError = await page
      .locator('text=/invalid|incorrect|not found|unable|failed/i')
      .first()
      .innerText()
      .catch(() => '');
    addFinding({
      type: 'auth-failure',
      severity: 'critical',
      route: '/login',
      viewport: ctx.viewport,
      message: `Login as ${label} did not leave /login`,
      detail: visibleError ? `Page showed: ${visibleError.slice(0, 200)}` : 'No error message surfaced.',
      screenshot: await screenshot(page, `login_failed_${label}`),
    });
  } else {
    log(`  logged in, landed on ${landed}`);
  }
  return ok;
}

/* ----------------------------------------------------------------------- main */

async function crawlPass({ browser, viewport, projectMap, authenticated, creds, label }) {
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    isMobile: viewport.isMobile,
    hasTouch: viewport.isMobile,
    deviceScaleFactor: viewport.isMobile ? 2 : 1,
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  const ctx = { viewport: viewport.name, route: '/', authenticated, websockets: [], closingDown: false };
  attachListeners(page, ctx);

  if (authenticated && creds) {
    const ok = await login(page, ctx, creds.email, creds.password, label);
    if (!ok) {
      ctx.closingDown = true;
      await context.close();
      return { websockets: ctx.websockets, loggedIn: false };
    }
  }

  const queue = [...projectMap.staticRoutePaths()];
  const visited = new Set();
  log(`\nCrawling [${viewport.name}${authenticated ? `, authenticated as ${label}` : ', anonymous'}] — ${queue.length} known routes`);

  while (queue.length && visited.size < CONFIG.maxPages) {
    const route = queue.shift();
    const normalised = route.replace(/\/+$/, '') || '/';
    if (visited.has(normalised) || normalised.includes(':') || normalised.includes('*')) continue;
    visited.add(normalised);

    const discovered = await visit(page, ctx, normalised);
    for (const href of discovered) {
      const p = (href.startsWith('/') ? href : `/${href}`).split('?')[0].split('#')[0];
      const n = p.replace(/\/+$/, '') || '/';
      if (!visited.has(n) && !queue.includes(n) && n.length < 80) queue.push(n);
    }
  }

  if (visited.size >= CONFIG.maxPages) {
    log(`  (stopped at QA_MAX_PAGES=${CONFIG.maxPages})`);
  }

  ctx.closingDown = true;
  await context.close();
  return { websockets: ctx.websockets, loggedIn: true, visited: [...visited] };
}

async function main() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  log('Esports Pakistan — full-stack QA bot');
  log(`  write mode    : ${CONFIG.allowWrites ? 'ENABLED (forms will be submitted)' : 'read-only (form submits skipped)'}`);
  log(`  browser       : ${CONFIG.browserChannel || 'playwright chromium'}${CONFIG.headless ? ' (headless)' : ' (headful)'}`);

  const reach = await preflight();
  const projectMap = createProjectMap({ repoRoot: REPO_ROOT });
  log(
    `\nProject map: ${projectMap.frontendRoutes.length} frontend routes, ` +
      `${projectMap.backendRoutes.length} backend API routes discovered`,
  );

  const hardStop = findings.some((f) => f.type === 'preflight' && f.severity === 'critical');
  const websockets = new Set();
  const passes = [];

  if (!hardStop) {
    const browser = await chromium.launch({
      headless: CONFIG.headless,
      ...(CONFIG.browserChannel ? { channel: CONFIG.browserChannel } : {}),
    });
    try {
      for (const viewport of VIEWPORTS) {
        const anon = await crawlPass({ browser, viewport, projectMap, authenticated: false });
        anon.websockets.forEach((w) => websockets.add(w));
        passes.push({ viewport: viewport.name, mode: 'anonymous', visited: anon.visited || [] });

        if (CONFIG.email && CONFIG.password) {
          const user = await crawlPass({
            browser, viewport, projectMap, authenticated: true,
            creds: { email: CONFIG.email, password: CONFIG.password }, label: 'user',
          });
          user.websockets.forEach((w) => websockets.add(w));
          passes.push({ viewport: viewport.name, mode: 'user', visited: user.visited || [] });
        }
        if (CONFIG.adminEmail && CONFIG.adminPassword) {
          const admin = await crawlPass({
            browser, viewport, projectMap, authenticated: true,
            creds: { email: CONFIG.adminEmail, password: CONFIG.adminPassword }, label: 'admin',
          });
          admin.websockets.forEach((w) => websockets.add(w));
          passes.push({ viewport: viewport.name, mode: 'admin', visited: admin.visited || [] });
        }
      }
    } finally {
      await browser.close();
    }
  } else {
    log('\nSkipping the crawl: a service was unreachable (see above).');
  }

  const results = {
    meta: {
      generatedAt: new Date().toISOString(),
      frontendUrl: CONFIG.frontendUrl,
      backendUrl: CONFIG.backendUrl,
      viewports: VIEWPORTS.map((v) => `${v.name} ${v.width}x${v.height}`),
      authenticatedPasses: passes.filter((p) => p.mode !== 'anonymous').map((p) => `${p.mode}@${p.viewport}`),
      credentialsProvided: {
        user: Boolean(CONFIG.email && CONFIG.password),
        admin: Boolean(CONFIG.adminEmail && CONFIG.adminPassword),
      },
      writeMode: CONFIG.allowWrites,
      reachability: reach,
      websocketsObserved: [...websockets],
      config: { ...CONFIG, password: undefined, adminPassword: undefined },
    },
    stats,
    passes,
    projectMap: {
      frontendRoutes: projectMap.frontendRoutes,
      backendRoutes: projectMap.backendRoutes,
    },
    findings,
  };

  fs.writeFileSync(path.join(OUT_DIR, 'qa-results.json'), JSON.stringify(results, null, 2));
  const report = buildReport(results, { repoRoot: REPO_ROOT });
  fs.writeFileSync(path.join(OUT_DIR, 'QA_REPORT.md'), report);

  const bySeverity = (s) => findings.filter((f) => f.severity === s).length;
  log('\nSummary');
  log(`  routes visited : ${stats.routesVisited}   pass: ${stats.pass}  fail: ${stats.fail}`);
  log(`  interactions   : ${stats.interactions}   skipped (unsafe): ${stats.skipped}`);
  log(`  API calls seen : ${stats.apiCalls}`);
  log(`  findings       : critical ${bySeverity('critical')}, high ${bySeverity('high')}, medium ${bySeverity('medium')}, low ${bySeverity('low')}, info ${bySeverity('info')}`);
  log(`\n  output/qa-results.json`);
  log(`  output/QA_REPORT.md`);

  // Exit non-zero only for genuinely broken things, so this can gate CI later.
  process.exit(bySeverity('critical') > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('\nQA bot crashed:', err);
  process.exit(2);
});
