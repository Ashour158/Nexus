/**
 * Record-level sharing on every record sub-route.
 *
 * WHY THIS EXISTS AS A HOOK AND NOT AS 50 GUARDS: record access was evaluated on
 * GET /accounts/:id, /contacts/:id and /deals/:id only. Every tab endpoint under
 * those records - timeline, attachments, audit, field history, related rows -
 * checked the module permission and then that the row existed in the tenant, so
 * a user refused an account could still read its timeline by asking for the
 * sub-resource directly. Fifty guards would drift the day someone adds a tab;
 * one hook keyed on the URL shape covers every current and future sub-route by
 * construction, and the route-table test fails when a new /:id/* GET appears
 * under a prefix this file does not know.
 *
 * WHAT IT CHECKS: the parent record, not the sub-resource. The sub-resources
 * carry no tenant or owner of their own; their access follows the record they
 * hang off. So the hook loads the parent row in the caller's tenant and asks
 * canAccessRecord for 'read' on it, which is the same question the record route
 * asks.
 *
 * DOUBLE-CHARGING: GET /accounts/:id, /contacts/:id and /deals/:id already call
 * canAccessRecord themselves. The hook SKIPS those three (see isRecordRoot) rather
 * than re-evaluating - skipping is visible and cheap, whereas relying on
 * idempotency would hide a second database round trip on the hottest routes.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../prisma.js';
import { resolveTeamMemberIds } from './team-resolver.js';
import { canAccessRecord, loadRecordForAccess, type SharingModule } from './sharing.js';

/**
 * The URL prefix of each module that carries record-level sharing, mapped to the
 * `SharingModule` key the loader switches on.
 *
 * Written out rather than derived. The first version singularised by dropping the
 * last character (`module.slice(0, -1)`), which is right for accounts, contacts,
 * deals and leads and wrong for activities: it produced `activitie`, the loader's
 * switch fell to `default: return null`, and the guard answered 404 for every
 * `/activities/:id` request - for the owner as well as for a refused caller. The
 * type below makes a value that is not a `SharingModule` a compile error, and
 * `sharing-modules.test.ts` makes a value the loader does not handle a test
 * failure, so a sixth module cannot repeat it either way.
 */
export const SHARING_MODULES = {
  accounts: 'account',
  contacts: 'contact',
  deals: 'deal',
  leads: 'lead',
  activities: 'activity',
} as const satisfies Record<string, SharingModule>;

/**
 * A record id segment: `:id`, `:dealId`, `:leadId`. The guard reads the module
 * from the prefix and the id from this segment, so a route that renames its
 * parameter keeps working and a route with no id segment does not match.
 */
const SHARING_GUARD_PATTERN = /^(?:\/api\/v1)?\/(?:accounts|contacts|deals|leads|activities)\/:[A-Za-z]*[Ii]d(?:\/|$)/;

/** The record routes that already evaluate sharing themselves: accounts, contacts, deals and, since #182, leads. */
const RECORD_ROOTS = [
  /^(?:\/api\/v1)?\/(?:accounts|contacts|deals|leads)\/:[A-Za-z]*[Ii]d\/?$/,
];

/** Does this URL shape carry a record id under a sharing module? */
export function sharingGuardMatches(url: string): boolean {
  return SHARING_GUARD_PATTERN.test(url.split('?')[0] ?? url);
}

/** The module a matched URL belongs to, or null when the guard does not match. */
export function sharingModuleFor(url: string): SharingModule | null {
  const path = url.split('?')[0] ?? url;
  for (const [prefix, module] of Object.entries(SHARING_MODULES)) {
    if (new RegExp(`^(?:/api/v1)?/${prefix}/:`).test(path)) return module;
  }
  return null;
}

/** A record root: the guard leaves it alone because the handler already checks. */
export function isRecordRoot(url: string): boolean {
  const path = url.split('?')[0] ?? url;
  return RECORD_ROOTS.some((pattern) => pattern.test(path));
}

/** The record id a matched request carries, taken from the path parameters. */
function recordIdFrom(request: FastifyRequest): string | null {
  const params = (request.params ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(params)) {
    if (/^[A-Za-z]*[Ii]d$/.test(key)) {
      const value = params[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return null;
}

/**
 * The preHandler. Registered globally in server.ts after the tenant binding, so
 * `request.user` is the verified principal and the tenant scope is bound.
 */
export function recordSharingGuard(prisma: CrmPrisma) {
  return async function sharingGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    // The SHAPE comes from the registered route pattern (`/accounts/:id/timeline`),
    // not the raw URL: a concrete URL cannot tell a record id from a static
    // segment like `/accounts/roots`, and matching on it would either miss every
    // request or guard the wrong ones.
    const pattern = (request as unknown as { routeOptions?: { url?: string } }).routeOptions?.url ?? request.url;
    if (!sharingGuardMatches(pattern) || isRecordRoot(pattern)) return;

    // These four Boolean probes enforce module permission, ownership and
    // canAccessRecord in their own handlers. The generic subresource denial
    // would distinguish a missing parent from a private one. Match only the
    // exact registered GET pattern, never the request URL or nested resources.
    const route = request.routeOptions?.url;
    if (request.method === 'GET' && route && [
      '/api/v1/accounts/:id/visibility',
      '/api/v1/contacts/:id/visibility',
      '/api/v1/leads/:id/visibility',
      '/api/v1/deals/:id/visibility',
    ].includes(route)) return;

    const module = sharingModuleFor(pattern);
    const id = recordIdFrom(request);
    if (!module || !id) return;

    const jwt = request.user as JwtPayload | undefined;
    if (!jwt?.tenantId) return; // the JWT preHandler has already answered 401

    // A missing parent is a 404 in the same shape the record routes answer, and a
    // load failure is a 500 - never an allow. This is the branch where a guard
    // quietly becomes decoration.
    // Only the restore command must read an archived parent. Keep the same
    // tenant/sharing checks and leave all other subresources active-only.
    const restoring = request.method === 'POST' && /^(?:\/api\/v1)?\/(?:leads|accounts|contacts|deals)\/:id\/restore\/?$/.test(pattern);
    const record = restoring
      ? await (prisma[module as 'lead'|'account'|'contact'|'deal'] as typeof prisma.lead).findFirst({ where: { tenantId: jwt.tenantId, id, deletedAt: { not: null } } })
      : await loadRecordForAccess(prisma, jwt.tenantId, module as never, id);
    if (!record) {
      void reply.code(404).send({
        success: false,
        error: { code: 'NOT_FOUND', message: `${module} '${id}' not found`, requestId: request.id },
      });
      return;
    }

    const allowed = await canAccessRecord(
      prisma,
      jwt.tenantId,
      jwt,
      module as never,
      record as unknown as Record<string, unknown>,
      restoring ? 'write' : 'read',
      record.ownerId && record.ownerId !== jwt.sub
        ? new Set(await resolveTeamMemberIds(jwt.sub, request.headers?.authorization, jwt.tenantId))
        : undefined
    );
    if (!allowed) {
      void reply.code(403).send({
        success: false,
        error: {
          code: 'FORBIDDEN',
          message: 'You do not have read access to this record',
          requestId: request.id,
        },
      });
    }
  };
}

/**
 * A refusal for a list request that names a parent record the caller cannot read.
 *
 * WHY 403 AND NOT AN EMPTY LIST: a silent empty list makes a refusal
 * indistinguishable from an account that happens to have nothing in it, and it
 * hides the decision from whoever reads the logs. The wording is the record
 * route's own, so a client sees one behaviour rather than two.
 *
 * Each pair is [module, id]; an absent id is skipped, so a list with no parent
 * keeps its current behaviour (the filterReadableRecords path).
 */
export async function parentSharingRefusal(
  prisma: CrmPrisma,
  jwt: JwtPayload,
  requestId: string,
  refs: ReadonlyArray<readonly [string, string | undefined | null]>,
  authorization?: string
): Promise<{ status: number; body: unknown } | null> {
  for (const [module, id] of refs) {
    if (!id) continue;
    const record = await loadRecordForAccess(prisma, jwt.tenantId, module as never, id);
    if (!record) {
      return {
        status: 404,
        body: {
          success: false,
          error: { code: 'NOT_FOUND', message: `${module} '${id}' not found`, requestId },
        },
      };
    }
    const allowed = await canAccessRecord(
      prisma,
      jwt.tenantId,
      jwt,
      module as never,
      record as unknown as Record<string, unknown>,
      'read',
      record.ownerId && record.ownerId !== jwt.sub
        ? new Set(await resolveTeamMemberIds(jwt.sub, authorization, jwt.tenantId))
        : undefined
    );
    if (!allowed) {
      return {
        status: 403,
        body: {
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'You do not have read access to this record',
            requestId,
          },
        },
      };
    }
  }
  return null;
}
