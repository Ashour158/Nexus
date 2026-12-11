import type { FastifyInstance } from 'fastify';
import { ValidationError, verifyInternalServiceToken } from '@nexus/service-utils';
import { ValidateTransitionSchema } from '@nexus/validation';
import type { createValidationService } from '../services/validation.service.js';
import { enterTenantScope } from '../request-context.js';

export async function registerBlueprintInternalRoutes(
  app: FastifyInstance,
  validation: ReturnType<typeof createValidationService>
): Promise<void> {
  app.post('/api/v1/blueprints/internal/validate-transition', async (request, reply) => {
    // The comparison lives in the shared verifier. It takes the header VALUE, so this service
    // keeps its own header name on the wire while having no comparison of its own.
    // It also removes a crash: timingSafeEqual throws when the two buffers differ in length,
    // so a wrong-length credential used to return 500 from this route instead of 401.
    const isValid = verifyInternalServiceToken(request.headers['x-blueprint-service-token']);
    if (!isValid) {
      return reply.code(401).send({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Invalid or missing service token' },
      });
    }
    const tenantHeader = String(request.headers['x-tenant-id'] ?? '');
    if (!tenantHeader) {
      return reply.code(400).send({
        success: false,
        error: { code: 'BAD_REQUEST', message: 'X-Tenant-Id header is required' },
      });
    }
    const parsed = ValidateTransitionSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError('Invalid body', parsed.error.flatten());
    }
    // Bind the tenant through the shared helper, not by writing the ALS key by
    // hand: `enterTenantScope` is the one place that knows the scope's shape, so a
    // binding here cannot drift from what the scoped client reads.
    enterTenantScope({ tenantId: tenantHeader });
    const data = await validation.validateTransition(parsed.data);
    return reply.send({ success: true, data });
  });
}
