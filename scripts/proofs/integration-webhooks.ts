import { createIntegrationPrisma } from './src/prisma.js';
import { createIntegrationSweeper } from './src/lib/tenant-sweep.js';
import { createWebhooksService } from './src/services/webhooks.service.js';
import { createFieldCrypto } from './src/lib/crypto.js';
import { runWithTenant } from '@nexus/service-utils/request-context';

const log = { info: (...a: any[]) => console.log('[info]', ...a.slice(1)), warn: (...a: any[]) => console.warn('[warn]', ...a.slice(1)), error: (...a: any[]) => console.error('[error]', ...a.slice(1)) };
const crypto = createFieldCrypto('0123456789abcdef0123456789abcdef');
const prisma = createIntegrationPrisma();
const sweep = await createIntegrationSweeper(log as any);

// The signing secret is encrypted at rest; seed real ciphertext for the two tenants
// through the scoped client, one tenant at a time.
for (const [tenantId, subId, plain] of [['tenant-a', 'sub-t1', 'secret-a'], ['tenant-b', 'sub-t2', 'secret-b']] as const) {
  await runWithTenant(tenantId, async () => {
    await (prisma as any).webhookSubscription.update({
      where: { id: subId },
      data: { secret: crypto.encrypt(plain) },
    });
  });
}

let posts: string[] = [];
(globalThis as any).fetch = async (url: string) => {
  posts.push(url);
  return { ok: true, status: 200, text: async () => 'ok' } as any;
};

const service = createWebhooksService({ prisma, sweep, crypto });
const delivered = await service.processDeliveryQueue(10);
console.log('PROCESSED', delivered);
console.log('POSTS', JSON.stringify(posts));

for (const tenantId of ['tenant-a', 'tenant-b']) {
  await runWithTenant(tenantId, async () => {
    const d = await (prisma as any).webhookDelivery.findMany({ select: { id: true, status: true, httpStatus: true, tenantId: true } });
    console.log('DB', tenantId, JSON.stringify(d));
  });
}
process.exit(0);
