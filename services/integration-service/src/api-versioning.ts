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
      transport: 'X-Nexus-Api-Version request header; the path carries the major version',
      default: DEFAULT_API_VERSION,
      deprecation: 'a deprecated version answers normally but carries Deprecation and Sunset response headers',
      sunset: 'a sunset version answers 410 with the version table',
      unknown: 'an unknown version is refused with 400 UNSUPPORTED_API_VERSION, never served as current',
    },
  };
}

export interface ApiVersionPolicyOptions {
  versions?: ApiVersionPolicy[];
  /** Prefix the policy applies to. Defaults to the external API. */
  pathPrefix?: string;
  now?: () => Date;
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
  const prefix = options.pathPrefix ?? '/api/v1/ext';
  const now = options.now ?? (() => new Date());

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    if (!path.startsWith(prefix)) return;

    const requested = normalizeVersion(
      (request.headers['x-nexus-api-version'] as string | undefined) ?? DEFAULT_API_VERSION
    );
    const policy = requested ? findVersion(requested, versions) : null;

    if (!policy) {
      return reply.code(400).send({
        success: false,
        error: {
          code: 'UNSUPPORTED_API_VERSION',
          message: 'API version ' + String(requested) + ' is not supported',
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
