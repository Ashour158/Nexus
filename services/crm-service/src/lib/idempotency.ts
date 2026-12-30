import { createHash, randomUUID } from 'node:crypto';
import { NexusError } from '@nexus/service-utils';
import type { FastifyRequest } from 'fastify';
import type { CrmPrisma } from '../prisma.js';

export interface IdempotentResult {
  statusCode: number;
  body: unknown;
}

function readKey(request: FastifyRequest): string | null {
  const headers = request.headers as Record<string, string | string[] | undefined>;
  const raw = headers['idempotency-key'] ?? headers['x-idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = (value ?? '').toString().trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Only the original authenticated caller, route, access revision and inputs
// may replay a previous response. Keys from the old tenant-only format have
// no verifiable audience and must never be replayed or silently re-created.
function requestDigest(request: FastifyRequest, tenantId: string) {
  const user = request.user as {sub?:string;tenantId?:string;accessVersion?:number;roles?:string[];permissions?:string[]} | undefined;
  if (!user?.sub || user.tenantId !== tenantId) throw new NexusError('UNAUTHORIZED','Sign in again.',401);
  const data = [tenantId, user.sub, user.accessVersion ?? 0, [...(user.roles ?? [])].sort(),
    [...(user.permissions ?? [])].sort(), request.method, request.routeOptions.url,
    request.params, request.query, request.body];
  const canonical = JSON.stringify(data, (_key,value) =>
    value && typeof value==='object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

export async function withIdempotency(
  prisma: CrmPrisma,
  request: FastifyRequest,
  tenantId: string,
  compute: () => Promise<IdempotentResult>
): Promise<IdempotentResult> {
  const key = readKey(request);
  if (!key) return compute();
  if (Buffer.byteLength(key)>512) throw new NexusError('INVALID_KEY','The request key is too long.',400);
  const digest = requestDigest(request,tenantId);
  const where = {tenantId, key: tenantId + ':' + key};
  const id = randomUUID();
  // One database reservation across workers. An uncertain completion stays
  // reserved for reconciliation instead of starting another customer write.
  const claimed = await prisma.idempotencyKey.createMany({
    data: [{tenantId,key:where.key,id,statusCode:102,response:{digest}}],skipDuplicates:true,
  });
  if (!claimed.count) {
    const prior = await prisma.idempotencyKey.findFirst({where,select:{statusCode:true,response:true}});
    const saved = prior?.response as {digest?:string;body?:unknown} | null;
    if (!prior || saved?.digest!==digest) {
      throw new NexusError('REQUEST_KEY_CONFLICT','This request key was already used. Review the original record.',409);
    }
    if (prior.statusCode===102 || !Object.hasOwn(saved,'body')) {
      throw new NexusError('REQUEST_PENDING','The original request is still pending confirmation. Check its status before retrying.',409);
    }
    return {statusCode:prior.statusCode,body:saved.body};
  }
  let result: IdempotentResult;
  try {
    result=await compute();
  } catch (error) {
    const status = (error as {statusCode?:number})?.statusCode;
    if (status && [400,401,403,404,409,412,422].includes(status)) {
      await prisma.idempotencyKey.deleteMany({where:{tenantId,key:where.key,id,statusCode:102}});
    }
    throw error;
  }
  await prisma.idempotencyKey.update({
    where:{id,tenantId,statusCode:102},
    data:{statusCode:result.statusCode,response:{digest,body:result.body} as never},
  });
  return result;
}
