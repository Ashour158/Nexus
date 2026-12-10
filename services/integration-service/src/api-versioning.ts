import type { FastifyInstance } from 'fastify';

/**
 * API versioning policy, enforced.
 *
 * A paragraph in a document is not a policy: nothing fails when a caller pins a
 * version that does not exist, and nothing tells anyone a version is going away.
 * So the policy is a table in code, a hook that applies it to every external
 * request, and an endpoint that publishes the same table to callers.
 *
 * The version travels in the path (`/api/v1/ext/...`) and, for callers that want
 * to pin one explicitly, in `X-Nexus-Api-Version`. A version that is not in the
 * table is refused rather than silently treated as current, because silently
 * serving the current version to a caller who asked for another one is how an
 * integration breaks without anyone noticing.
 */

export type ApiVersionStatus = 'current' | 'deprecated' | 'sunset';

export interface ApiVersionPolicy {
  version: string;
  status: ApiVersionStatus;
  /** ISO date the version became available. */
  since: string;
  /** ISO date it stopped being recommended, when deprecated. */
  deprecatedAt?: string;
  /** ISO date it stops answering, when a sunset has been announced. */
  sunsetAt?: string;
  notes?: string;
}

/**
 * The live table. Changing a version's status is a code change with a test,
 * which is the point: a sunset date that only exists in a wiki is not a policy.
 */
export const API_VERSIONS: ApiVersionPolicy[] = [
  {
    version: 'v1',
    status: 'current',
    since: '2026-12-01',
    notes:
      'First published external version: quotes, invoices, products, webhook subscriptions and deliveries.',
  },
];

export const DEFAULT_API_VERSION = 'v1';

/** `1`, `V1` and `v1.0` all mean v1; anything else is left alone to be refused. */
export function normalizeVersion(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const match = /^v?(\d+)(?:\.\d+)?$/.exec(value);
  if (!match) return value;
  return 'v' + match[1];
}

export function findVersion(version: string, versions: ApiVersionPolicy[] = API_VERSIONS): ApiVersionPolicy | null {
  return versions.find((candidate) => candidate.version === version) ?? null;
}

export function publishedPolicy(versions: ApiVersionPolicy[] = API_VERSIONS) {
  const current = versions.find((v) => v.status === 'current');
  return {
    current: current?.version ?? null,
    supported: versions.filter((v) => v.status !== 'sunset').map((v) => v.version),
    versions: versions.map((v) => ({
      version: v.version,
      status: v.status,
      since: v.since,
      deprecatedAt: v.deprecatedAt ?? null,
      sunsetAt: v.sunsetAt ?? null,
      notes: v.notes ?? null,
    })),
    rules: {
      transport: 'the major version is in the path (/api/vN/ext/...); X-Nexus-Api-Version may pin it and must agree',
      required: 'a request that carries no version in the path is refused with 400 API_VERSION_REQUIRED; there is no default',
      mismatch: 'a header that contradicts the path version is refused with 400 API_VERSION_MISMATCH',
      deprecation: 'a deprecated version answers normally but carries Deprecation and Sunset response headers',
      sunset: 'a sunset version answers 410 with the version table',
      unknown: 'an unknown version is refused with 400 UNSUPPORTED_API_VERSION, never served as current',
    },
  };
}

export interface ApiVersionPolicyOptions {
  versions?: ApiVersionPolicy[];
  /** Root the external API lives under. Defaults to `/api`. */
  root?: string;
  now?: () => Date;
}

/** `/api/v1/ext/...`, `/api/v1/ext` - the version is in the path, where callers write it. */
function matchVersionedPath(path: string, root: string): { version: string } | null {
  const pattern = new RegExp('^' + escapeForRegExp(root) + '/v(\\d+)(?:\\.\\d+)?/ext(?:/|$)', 'i');
  const match = pattern.exec(path);
  return match ? { version: match[1] ?? '' } : null;
}

/** `/api/ext/...` - the external surface reached with no version at all. */
function isUnversionedExtPath(path: string, root: string): boolean {
  const pattern = new RegExp('^' + escapeForRegExp(root) + '/ext(?:/|$)', 'i');
  return pattern.test(path);
}

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Applies the policy to every request under the external prefix. Registered as
 * an `onRequest` hook so a refused version never reaches a handler, a database
 * query or a token lookup.
 */
export async function registerApiVersionPolicy(
  app: FastifyInstance,
  options: ApiVersionPolicyOptions = {}
): Promise<void> {
  const versions = options.versions ?? API_VERSIONS;
  const root = options.root ?? '/api';
  const now = options.now ?? (() => new Date());

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    const versioned = matchVersionedPath(path, root);

    if (!versioned) {
      if (!isUnversionedExtPath(path, root)) return;
      // The external surface, reached with no version anywhere in the request.
      // Answering with the default here is how an integration silently ends up
      // on the wrong version the day a second one ships, and nobody goes looking
      // for a default they never set. Refused instead.
      return reply.code(400).send({
        success: false,
        error: {
          code: 'API_VERSION_REQUIRED',
          message:
            'The external API requires a version in the path, for example ' +
            root +
            '/' +
            DEFAULT_API_VERSION +
            '/ext/...',
          requestId: request.id,
        },
        ...publishedPolicy(versions),
      });
    }

    const pathVersion = normalizeVersion(versioned.version);
    const headerRaw = request.headers['x-nexus-api-version'] as string | undefined;
    const headerVersion = headerRaw === undefined ? null : normalizeVersion(headerRaw);

    // An unknown version is the more useful answer when both are wrong: it says
    // the version does not exist rather than that the caller contradicted itself.
    if (headerVersion && !findVersion(headerVersion, versions)) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'UNSUPPORTED_API_VERSION',
          message: 'API version ' + String(headerVersion) + ' is not supported',
          requestId: request.id,
        },
        ...publishedPolicy(versions),
      });
    }

    // A caller who pins one version and addresses another is asking an
    // unanswerable question. Say so instead of picking one of the two.
    if (headerVersion && pathVersion && headerVersion !== pathVersion) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'API_VERSION_MISMATCH',
          message:
            'Path version ' +
            pathVersion +
            ' does not match X-Nexus-Api-Version ' +
            headerVersion,
          requestId: request.id,
        },
        ...publishedPolicy(versions),
      });
    }

    const policy = pathVersion ? findVersion(pathVersion, versions) : null;

    if (!policy) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'UNSUPPORTED_API_VERSION',
          message: 'API version ' + String(pathVersion) + ' is not supported',
          requestId: request.id,
        },
        ...publishedPolicy(versions),
      });
    }

    if (policy.status === 'sunset') {
      return reply.code(410).send({
        success: false,
        error: {
          code: 'API_VERSION_SUNSET',
          message: 'API version ' + policy.version + ' was retired on ' + (policy.sunsetAt ?? 'an unstated date'),
          requestId: request.id,
        },
        ...publishedPolicy(versions),
      });
    }

    reply.header('X-Nexus-Api-Version', policy.version);
    if (policy.status === 'deprecated') {
      reply.header('Deprecation', 'true');
      if (policy.sunsetAt) {
        const sunset = new Date(policy.sunsetAt);
        reply.header('Sunset', Number.isNaN(sunset.getTime()) ? policy.sunsetAt : sunset.toUTCString());
      }
      if (policy.deprecatedAt) reply.header('X-Nexus-Api-Deprecated-At', policy.deprecatedAt);
    }
    // Recorded so a handler can read which version it is answering.
    (request as unknown as { apiVersion?: string }).apiVersion = policy.version;
    void now;
  });
}
