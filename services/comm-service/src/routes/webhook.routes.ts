import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import crypto from 'node:crypto';
import { runInTenantScope } from '@nexus/service-utils';
import type { CommPrisma } from '../prisma.js';
import type { createOutboxService } from '../services/outbox.service.js';
import { findOutboxRowForTracking } from '../lib/pinned-lookup.js';

const TRACKING_SECRET = process.env.TRACKING_SECRET ?? '';

const TrackSchema = z.object({
  messageId: z.string().min(1),
  kind: z.enum(['open', 'click']),
});

/**
 * The tracking token is an HMAC over the message id, so a token that verifies is
 * proof the caller was given the link for that message.
 *
 * The length check is not defensive padding: `crypto.timingSafeEqual` THROWS on
 * buffers of different lengths, so before this every malformed token (any length
 * other than 64) produced a 500 instead of a 401.
 */
function verifyTrackingToken(messageId: string, token: string): boolean {
  if (!TRACKING_SECRET) return false;
  const expected = Buffer.from(crypto.createHmac('sha256', TRACKING_SECRET).update(messageId).digest('hex'));
  const provided = Buffer.from(token);
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/**
 * Email open / click tracking. PUBLIC (`/api/v1/webhooks/` is JWT-exempt).
 *
 * Two-step tenant resolution, because the token names a row and only that row can
 * say which tenant owns it:
 *   1. `findOutboxRowForTracking` reads the row through a read-only pin keyed on the
 *      message id the verified token names. Before this the lookup ran with no
 *      tenant, matched nothing, and every open and click was silently dropped.
 *   2. The write runs under the tenant that row carries, through the tenant-scoped
 *      client, so tenant_isolation governs it like any other write.
 *
 * `prisma` here is the tenant-scoped client from prisma.ts (getScopedPrisma);
 * `pinPrisma` is the raw client, which is the only one a pin may use (see
 * lib/pinned-lookup.ts).
 */
export async function registerWebhookRoutes(
  app: FastifyInstance,
  outbox: ReturnType<typeof createOutboxService>,
  prisma: CommPrisma,
  pinPrisma: CommPrisma
): Promise<void> {
  await app.register(
    async (r) => {
      r.post('/webhooks/track', async (request, reply) => {
        const query = request.query as Record<string, string | undefined>;
        const token = query.trackingToken;
        if (!token) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Missing trackingToken', requestId: request.id } });
        }
        const parsed = TrackSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Validation failed', details: parsed.error.flatten(), requestId: request.id } });
        }
        if (!verifyTrackingToken(parsed.data.messageId, token)) {
          return reply.code(401).send({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid tracking token', requestId: request.id } });
        }

        const row = await findOutboxRowForTracking(pinPrisma, parsed.data.messageId);
        if (!row) {
          // A verified token for a row that no longer exists: the message was
          // deleted, or the token was minted for an id we never issued.
          return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Unknown tracking id', requestId: request.id } });
        }

        await runInTenantScope({ tenantId: row.tenantId }, () =>
          parsed.data.kind === 'open'
            ? outbox.trackOpen(row.id, prisma)
            : outbox.trackClick(row.id, prisma)
        );

        return reply.send({ success: true, data: { ok: true } });
      });
    },
    { prefix: '/api/v1' }
  );
}
