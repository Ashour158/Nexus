import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * The route table a service declares, read from its route sources.
 *
 * This is deliberately not derived from the Prisma models or from a list someone
 * maintains by hand: it reads the `app.get('/path', ...)` calls the service
 * registers, so a contract can be checked against what the service actually
 * answers. Route modules that build a path from a variable are reported as
 * `dynamic` rather than silently skipped, because a path the scanner cannot see
 * is exactly the path that would drift out of the contract unnoticed.
 */

/** Fastify writes `:id`, a template literal writes `${id}`, OpenAPI writes `{id}`. */
export function normalizePath(path: string): string {
  return path.replace(/\$\{([^}]+)\}/g, '{$1}').replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

export interface RouteEntry {
  method: string;
  path: string;
  file: string;
}

export interface ScanResult {
  routes: RouteEntry[];
  /** Route calls whose path is not a plain string literal. */
  dynamic: Array<{ file: string; method: string }>;
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const ROUTE_CALL = new RegExp(
  `\\.(${HTTP_METHODS.join('|')})\\(\\s*(['"\`])([^'"\`]*)\\2`,
  'gi'
);
/** A register call that mounts a prefix, with the literal default if it uses one. */
const PREFIX_CALL = /prefix:\s*(?:process\.env\.[A-Z0-9_]+(?:\s*\?\?\s*)?)?\s*(['"`])([^'"`]*)\1/g;
const CONCATENATED_PATH = new RegExp(
  `\\.(${HTTP_METHODS.join('|')})\\(\\s*[^,)]*?\\+`,
  'gi'
);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function joinPath(prefix: string, path: string): string {
  if (!prefix) return path;
  if (path.startsWith(prefix)) return path;
  const left = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const right = path.startsWith('/') ? path : '/' + path;
  return left + right;
}

/**
 * @param serviceDir  path to `services/<name>`
 * @param routeSubdir defaults to `src/routes`; the whole `src` is scanned when a
 *                    service registers routes elsewhere.
 */
export function scanServiceRoutes(serviceDir: string, routeSubdir = 'src/routes'): ScanResult {
  const dir = resolve(serviceDir, routeSubdir);
  const files = walk(dir);
  const routes: RouteEntry[] = [];
  const dynamic: Array<{ file: string; method: string }> = [];

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const rel = relative(serviceDir, file);

    // A file may mount its routes under a prefix; take the first literal one.
    let prefix = '';
    PREFIX_CALL.lastIndex = 0;
    const prefixMatch = PREFIX_CALL.exec(text);
    if (prefixMatch) prefix = prefixMatch[2];

    ROUTE_CALL.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ROUTE_CALL.exec(text)) !== null) {
      const method = match[1].toUpperCase();
      const path = match[3];
      if (!path.startsWith('/')) continue; // not a route path (e.g. a header name)
      routes.push({ method, path: joinPath(prefix, path), file: rel });
    }

    CONCATENATED_PATH.lastIndex = 0;
    let concat: RegExpExecArray | null;
    while ((concat = CONCATENATED_PATH.exec(text)) !== null) {
      dynamic.push({ file: rel, method: concat[1].toUpperCase() });
    }
  }

  // De-duplicate: the same route can be declared in more than one place (a
  // handler registered twice is a bug, but not a contract problem).
  const seen = new Set<string>();
  const unique = routes.filter((route) => {
    const key = route.method + ' ' + route.path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { routes: unique.sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method)), dynamic };
}
