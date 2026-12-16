/**
 * Request-body guards applied to every service.
 *
 * Covers the two body-handling classes of bug that zod validation does not:
 *
 *  1. PROTOTYPE POLLUTION. `JSON.parse('{"__proto__":{"admin":true}}')` creates
 *     an own `__proto__` key. Handlers then spread or deep-merge bodies into
 *     objects (`{...existing, ...body}`, lodash merge, Prisma `data: body`), and
 *     a nested `__proto__`/`constructor`/`prototype` key can reach
 *     Object.prototype, turning one crafted PATCH into process-wide privilege
 *     escalation. Zod strips unknown keys only where a strict schema is used,
 *     and several handlers pass `request.body as any` straight through, so the
 *     rejection has to happen before any handler sees the body.
 *
 *  2. CONTENT-TYPE CONFUSION. A body sent as
 *     `application/x-www-form-urlencoded` (or another parser a route did not
 *     expect) is not parsed into the shape a zod schema expects, and the
 *     fastify content-type validation bypass advisory class is exactly this
 *     shape. Mutating routes accept JSON only; anything else is a 415 rather
 *     than a silently empty body that later writes `undefined` to a column.
 *
 * Both are checked in `preValidation`, i.e. before route validation and before
 * any handler runs.
 */

export interface BodyGuardLogger {
  warn?: (obj: unknown, msg?: string) => void;
}

/** Keys that must never appear in a JSON body at any depth. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_DEPTH = 12;
const MAX_NODES = 20000;

/**
 * Returns the dotted path of the first forbidden key found, or null.
 *
 * Iterative (explicit stack) so a deeply nested body cannot blow the call stack,
 * and bounded so a pathological payload cannot burn CPU.
 */
export function findForbiddenBodyKey(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null;
  const stack: Array<{ value: unknown; path: string; depth: number }> = [
    { value: body, path: '', depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    if (current.depth > MAX_DEPTH) continue;
    if (++visited > MAX_NODES) break;
    if (current.value === null || typeof current.value !== 'object') continue;
    if (Array.isArray(current.value)) {
      for (let i = 0; i < current.value.length; i += 1) {
        stack.push({ value: current.value[i], path: `${current.path}[${i}]`, depth: current.depth + 1 });
      }
      continue;
    }
    for (const key of Object.keys(current.value as Record<string, unknown>)) {
      const path = current.path ? `${current.path}.${key}` : key;
      if (FORBIDDEN_KEYS.has(key)) return path;
      stack.push({
        value: (current.value as Record<string, unknown>)[key],
        path,
        depth: current.depth + 1,
      });
    }
  }
  return null;
}

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Minimal structural type: keeps this module free of a hard fastify dependency. */
interface HookableApp {
  addHook(
    name: 'preValidation',
    hook: (request: any, reply: any) => Promise<unknown> | unknown
  ): unknown;
}

export interface BodyGuardOptions {
  /** Paths that legitimately accept non-JSON bodies (multipart uploads, webhooks). */
  skipPrefixes?: string[];
  oauthTokenForm?: boolean;
  logger?: BodyGuardLogger;
}

const DEFAULT_SKIP_PREFIXES = [
  '/health',
  '/ready',
  '/metrics',
  '/api/v1/webhooks/',
  '/api/v1/whatsapp/webhook',
  '/api/v1/internal/',
];

export function registerBodyGuards(app: HookableApp, options: BodyGuardOptions = {}): void {
  const skipPrefixes = [...DEFAULT_SKIP_PREFIXES, ...(options.skipPrefixes ?? [])];

  app.addHook('preValidation', async (request: any, reply: any) => {
    const method = String(request.method ?? '').toUpperCase();
    if (READ_METHODS.has(method)) return;

    const rawUrl = String(request.url ?? '');
    const path = rawUrl.split('?')[0] ?? '';
    if (skipPrefixes.some((prefix) => path.startsWith(prefix))) return;

    const contentType = String(request.headers?.['content-type'] ?? '').toLowerCase();
    const oauthForm = options.oauthTokenForm && method === 'POST' && path === '/api/v1/ext/v1/oauth/token';
    if (!oauthForm && contentType.startsWith('application/x-www-form-urlencoded')) {
      options.logger?.warn?.({ path, method }, 'rejected form-encoded body on a mutating route');
      return reply.code(415).send({
        success: false,
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Send this request as application/json.',
          requestId: request.id,
        },
      });
    }

    const body = request.body;
    if (body === undefined || body === null) return;
    if (typeof body !== 'object') return;

    const offending = findForbiddenBodyKey(body);
    if (offending) {
      options.logger?.warn?.({ path, method, offending }, 'rejected body with a forbidden key');
      return reply.code(400).send({
        success: false,
        error: {
          code: 'INVALID_BODY_KEY',
          message: 'Request body contains a reserved property name.',
          requestId: request.id,
        },
      });
    }
  });
}
