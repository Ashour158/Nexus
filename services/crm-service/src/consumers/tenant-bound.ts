import { runWithTenant } from '@nexus/service-utils/request-context';

type Envelope = { tenantId?: string; payload?: unknown; metadata?: unknown };
type Handler = (event: any, message?: any) => Promise<unknown>;

/**
 * Bind the tenant around a consumer handler.
 *
 * NexusConsumer already wraps every handler in
 * `runWithTenant(event.tenantId, ...)` (packages/kafka/src/index.ts:418), but it
 * reads the tenant from the ENVELOPE only. crm's handlers resolve the tenant as
 * `event.tenantId ?? payload.tenantId ?? metadata.tenantId`
 * (engagement-timeline.consumer.ts:352, quote-projection.consumer.ts:110), so an
 * event whose tenant travels inside the payload was handled with nothing in
 * scope: the framework's binding was empty, and every tenant-scoped Prisma call
 * in the handler then refused to run (TenantContextError) or, before the scoped
 * client, ran unscoped against every tenant's rows.
 *
 * Binding here uses the same helper the framework uses, so a nested binding is
 * harmless - the inner call simply re-enters with the same tenant.
 */
export function tenantBound<H extends Handler>(handler: H): H {
  return ((event: Envelope & any, message?: any) => {
    const payload = (event?.payload ?? {}) as Record<string, unknown>;
    const metadata = (event?.metadata ?? {}) as Record<string, unknown>;
    const tenantId =
      (typeof event?.tenantId === 'string' && event.tenantId) ||
      (typeof payload.tenantId === 'string' && payload.tenantId) ||
      (typeof metadata.tenantId === 'string' && metadata.tenantId) ||
      '';
    return tenantId ? runWithTenant(tenantId, () => handler(event, message)) : handler(event, message);
  }) as H;
}
