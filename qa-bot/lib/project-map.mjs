/**
 * Maps a failing URL or API request back to the source file that owns it.
 *
 * This is what lets the report say "fix src/pages/tournamentdetail.jsx" instead
 * of "something on /tournaments/3 is broken". It is built by reading the project
 * rather than hardcoding a table, so it keeps working as routes are added.
 *
 * Everything here degrades gracefully: if a file is missing or its shape changes,
 * the map comes back partially filled and the report simply omits the "suspected
 * source" line rather than failing the run.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Reads a file, returning '' instead of throwing when it isn't there. */
function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Frontend: pair up `const Foo = lazy(() => import("@/pages/foo"))` with
 * `<Route path="/bar" element={<Foo />} />`.
 *
 * Nested routes are flattened by prefixing the parent `path` when a route sits
 * inside `<Route path="/admin" ...>` — tracked by brace depth, which is crude but
 * sufficient for this file's shape (one `<Route>` per line).
 */
export function readFrontendRoutes(frontendDir) {
  const appSource = read(path.join(frontendDir, 'src', 'App.jsx'));
  if (!appSource) return [];

  const components = new Map();
  const lazyRe = /const\s+(\w+)\s*=\s*lazy\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']/g;
  for (const [, name, spec] of appSource.matchAll(lazyRe)) {
    components.set(name, spec.replace(/^@\//, 'src/'));
  }
  // Statically imported route components (PageNotFound and friends).
  const staticRe = /^import\s+(\w+)\s+from\s+["'](@\/(?:pages|lib|components)\/[^"']+)["']/gm;
  for (const [, name, spec] of appSource.matchAll(staticRe)) {
    if (!components.has(name)) components.set(name, spec.replace(/^@\//, 'src/'));
  }

  const routes = [];
  let parentPath = '';
  for (const line of appSource.split('\n')) {
    // A parent layout route that carries its own path (e.g. /admin) opens a scope.
    const parent = line.match(/<Route\s+path="([^"]+)"\s+element=\{<(\w+)\s*\/?>\}\s*>\s*$/);
    if (parent) {
      parentPath = parent[1];
      routes.push({ pattern: parent[1], component: parent[2], file: components.get(parent[2]) || null });
      continue;
    }
    if (/<\/Route>/.test(line)) parentPath = '';

    const m = line.match(/<Route\s+(?:path="([^"]*)"\s+)?element=\{<(\w+)[^}]*\/>\}/);
    if (!m) continue;
    const [, rawPath, component] = m;
    if (rawPath === undefined) continue; // pathless guard wrapper
    const pattern = rawPath.startsWith('/')
      ? rawPath
      : `${parentPath}/${rawPath}`.replace(/\/+/g, '/');
    routes.push({ pattern, component, file: components.get(component) || null });
  }
  // `index` routes resolve to their parent's path.
  return routes.filter((r) => r.pattern && r.pattern !== '*');
}

/**
 * Backend: read every app's urls.py and pair each `path('x/', views.Y)` with the
 * views module that app owns, so an API failure points at a real file + class.
 */
export function readBackendRoutes(backendDir) {
  const routes = [];
  let apps = [];
  try {
    apps = fs
      .readdirSync(backendDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(backendDir, e.name, 'urls.py')))
      .map((e) => e.name);
  } catch {
    return routes;
  }

  for (const app of apps) {
    const source = read(path.join(backendDir, app, 'urls.py'));
    const re = /path\(\s*['"]([^'"]*)['"]\s*,\s*([\w.]+)/g;
    for (const [, urlPath, handler] of source.matchAll(re)) {
      routes.push({
        // config/urls.py mounts every app under /api/.
        pattern: `/api/${urlPath}`.replace(/\/+/g, '/'),
        handler: handler.replace(/^views\./, '').replace(/\.as_view$/, ''),
        file: `backend/${app}/urls.py`,
        viewFile: `backend/${app}/views.py`,
        app,
      });
    }
  }
  return routes;
}

/** Turns `/api/tournaments/<int:pk>/` into a RegExp that matches a real request. */
function patternToRegExp(pattern) {
  const source = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/<[^>]+>/g, '[^/]+')
    .replace(/:\w+/g, '[^/]+');
  return new RegExp(`^${source}$`);
}

/** Longest-pattern-first, so `/tournaments/:id/bracket` beats `/tournaments/:id`. */
function bestMatch(routes, candidatePath) {
  const matches = routes
    .filter((r) => patternToRegExp(r.pattern).test(candidatePath))
    .sort((a, b) => b.pattern.length - a.pattern.length);
  return matches[0] || null;
}

export function createProjectMap({ repoRoot }) {
  const frontendRoutes = readFrontendRoutes(path.join(repoRoot, 'frontend'));
  const backendRoutes = readBackendRoutes(path.join(repoRoot, 'backend'));

  return {
    frontendRoutes,
    backendRoutes,

    /** All concrete frontend paths worth visiting (parameterised ones excluded). */
    staticRoutePaths() {
      return frontendRoutes
        .map((r) => r.pattern)
        .filter((p) => !p.includes(':') && !p.includes('*'))
        .filter((p, i, all) => all.indexOf(p) === i);
    },

    /** Which page component owns this browser URL path. */
    forUrlPath(urlPath) {
      return bestMatch(frontendRoutes, urlPath.replace(/\/+$/, '') || '/');
    },

    /** Which Django view owns this API request path. */
    forApiPath(apiPath) {
      const normalised = apiPath.split('?')[0];
      return (
        bestMatch(backendRoutes, normalised) ||
        bestMatch(backendRoutes, normalised.endsWith('/') ? normalised : `${normalised}/`)
      );
    },
  };
}
