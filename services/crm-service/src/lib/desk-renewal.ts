import type { FastifyRequest } from 'fastify';
import { checkPermission, PERMISSIONS, resolveRecordScope } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import { CreateDealSchema, IdParamSchema } from '@nexus/validation';
import type { CrmPrisma } from '../prisma.js';
import { resolveSubordinateIds } from './access-context.js';
import { BridgeError, connection, deskIdentifier, ensureLinked } from './desk-bridge.js';
import { canReadAccountDetail } from './sharing.js';

// Only the renewal workspace accepts legacy, opaque CRM keys. Shape validation
// alone must never make an external account or an unverified owner eligible.
export const renewalAccountId = IdParamSchema.shape.id.or(deskIdentifier);
export const renewalDealSchema = CreateDealSchema.extend({
  accountId: renewalAccountId,
  ownerId: CreateDealSchema.shape.ownerId.or(deskIdentifier),
});

export async function checkLegacyRenewal(
  db: CrmPrisma,
  req: FastifyRequest,
  accountId: string,
  ownerId?: string,
) {
  if (IdParamSchema.shape.id.safeParse(accountId).success &&
      (ownerId === undefined || CreateDealSchema.shape.ownerId.safeParse(ownerId).success)) return;

  const jwt = req.user as JwtPayload;
  const permissions = jwt.permissions ?? [];
  if (!checkPermission(permissions, PERMISSIONS.ACCOUNTS.READ) ||
      (ownerId !== undefined && ownerId !== jwt.sub)) throw new BridgeError(403);

  const active = connection(jwt.tenantId, accountId);
  if (!active?.link.crmActors.includes(jwt.sub) || !active.link.scopes.includes('referral')) {
    throw new BridgeError(403);
  }
  const account = await db.account.findFirst({
    where: { id: accountId, tenantId: jwt.tenantId, deletedAt: null },
    select: { id: true, ownerId: true },
  });
  if (!account) throw new BridgeError(403);
  const team = account.ownerId !== jwt.sub && resolveRecordScope(permissions, PERMISSIONS.ACCOUNTS.READ) === 'team'
    ? await resolveSubordinateIds(jwt, req.headers.authorization) : undefined;
  if (!await canReadAccountDetail(db, jwt, account, team)) throw new BridgeError(403);
  await ensureLinked(db, active);
}

export async function renewalAccountParams(db: CrmPrisma, req: FastifyRequest) {
  const params = IdParamSchema.extend({ id: renewalAccountId }).parse(req.params);
  await checkLegacyRenewal(db, req, params.id);
  return params;
}
