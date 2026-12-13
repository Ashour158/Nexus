/**
 * Record-level sharing for the GraphQL surface.
 *
 * WHY THIS EXISTS: the HTTP routes got record sharing (lib/record-sharing-guard.ts, one
 * hook keyed on the URL shape). This service also serves GraphQL from the same records,
 * with 40 resolver entry points, and nothing under src/graphql called canAccessRecord -
 * the resolvers scoped by tenant alone. A user refused a contact on GET /contacts/:id
 * could still ask GraphQL for that contact by id, inside their own tenant. Closing one
 * door and leaving the other open is not enforcement, it is a partial control that reads
 * like one.
 *
 * ONE POLICY, TWO SURFACES: every decision here goes through lib/sharing.ts -
 * canAccessRecord, filterReadableRecords, loadRecordForAccess - the same functions the
 * HTTP hook calls. There is no second policy to drift from the first.
 *
 * FAIL CLOSED, in three places the old resolvers did not:
 *  - no verified tenant is an error, not an empty `where` that reads every row;
 *  - a record the caller cannot read is NOT_FOUND when it does not exist and FORBIDDEN
 *    when it exists and is not theirs, which is the same pair the HTTP guard answers;
 *  - the tenant on a create comes from the session, never from the input, so a client
 *    cannot ask for a row in another tenant.
 */
import { GraphQLError } from 'graphql';
import type { JwtPayload } from '@nexus/shared-types';
import type { AccessMode, AccessibleRecord, SharingModule } from '../lib/sharing.js';
import { canAccessRecord, filterReadableRecords, loadRecordForAccess } from '../lib/sharing.js';
import type { GraphQLContext } from './context.js';

/** The modules that carry record-level sharing. Notes, pipelines and stages do not. */
export type SharingResolverModule = SharingModule;

const PARENT_KEYS: ReadonlyArray<readonly [string, SharingResolverModule]> = [
  ['accountId', 'account'],
  ['contactId', 'contact'],
  ['dealId', 'deal'],
  ['leadId', 'lead'],
  ['activityId', 'activity'],
];

function refusal(code: string, message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code } });
}

/** The verified tenant, or a refusal. Never a default. */
export function requireTenant(ctx: GraphQLContext): string {
  if (!ctx.tenantId) throw refusal('UNAUTHENTICATED', 'A verified token with a tenant is required');
  return ctx.tenantId;
}

/** The verified principal, or a refusal: sharing is decided against a person, not a tenant. */
export function requirePrincipal(ctx: GraphQLContext): JwtPayload {
  requireTenant(ctx);
  if (!ctx.jwt) throw refusal('UNAUTHENTICATED', 'A verified token is required');
  return ctx.jwt;
}

/**
 * Assert the caller may READ this record, and return the tenant to query with.
 * NOT_FOUND for a record that does not exist in the tenant; FORBIDDEN for one that
 * exists and is not the caller's - the same pair the HTTP guard answers, so a client
 * sees one behaviour on both surfaces.
 */
export async function assertReadableRecord(
  ctx: GraphQLContext,
  module: SharingResolverModule,
  id: string
): Promise<string> {
  const tenantId = requireTenant(ctx);
  const jwt = requirePrincipal(ctx);
  const record = await loadRecordForAccess(ctx.prisma, tenantId, module, id);
  if (!record) throw refusal('NOT_FOUND', `${module} '${id}' not found`);
  const allowed = await canAccessRecord(ctx.prisma, tenantId, jwt, module, record as unknown as Record<string, unknown>, 'read');
  if (!allowed) throw refusal('FORBIDDEN', 'You do not have read access to this record');
  return tenantId;
}

/** Assert the caller may WRITE this record (update, delete, retarget). */
export async function assertWritableRecord(
  ctx: GraphQLContext,
  module: SharingResolverModule,
  id: string
): Promise<string> {
  const tenantId = requireTenant(ctx);
  const jwt = requirePrincipal(ctx);
  const record = await loadRecordForAccess(ctx.prisma, tenantId, module, id);
  if (!record) throw refusal('NOT_FOUND', `${module} '${id}' not found`);
  const allowed = await canAccessRecord(ctx.prisma, tenantId, jwt, module, record as unknown as Record<string, unknown>, 'write' as AccessMode);
  if (!allowed) throw refusal('FORBIDDEN', 'You do not have write access to this record');
  return tenantId;
}

/** Filter a page down to the records the caller may read, in one context load. */
export async function readableRecords<T extends { id?: unknown }>(
  ctx: GraphQLContext,
  module: SharingResolverModule,
  records: readonly T[]
): Promise<T[]> {
  const tenantId = requireTenant(ctx);
  const jwt = requirePrincipal(ctx);
  const readable = await filterReadableRecords(
    ctx.prisma,
    tenantId,
    jwt,
    module,
    records as unknown as AccessibleRecord[]
  );
  return readable as unknown as T[];
}

/**
 * The tenant a CREATE runs in, and the parent records it hangs off.
 *
 * Two rules: the tenant comes from the session (an input.tenantId that disagrees is a
 * refusal, not an override), and a create that names a parent record the caller cannot
 * read is refused - otherwise a mutation is a way to attach a note to somebody else's
 * contact, which is the worse half of a read-only gap.
 */
export async function assertCreatable(
  ctx: GraphQLContext,
  input: Record<string, unknown> | null | undefined
): Promise<string> {
  const tenantId = requireTenant(ctx);
  const claimed = input?.tenantId;
  if (typeof claimed === 'string' && claimed.length > 0 && claimed !== tenantId) {
    throw refusal('FORBIDDEN', 'A record cannot be created in another tenant');
  }
  for (const [key, module] of PARENT_KEYS) {
    const value = input?.[key];
    if (typeof value === 'string' && value.length > 0) {
      await assertReadableRecord(ctx, module, value);
    }
  }
  return tenantId;
}
