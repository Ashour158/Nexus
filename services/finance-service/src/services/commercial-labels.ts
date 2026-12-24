import { recordedIssuer } from '../lib/issuer.js';
import { callInternalService } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';

export async function customerLabel(tenantId: string, id: string) {
  if (!id) return null;
  try {
    const result = await callInternalService<{ data?: { id: string; name?: string } }>({
      service: 'crm-service', tenantId, baseUrl: process.env.CRM_SERVICE_URL ?? 'http://localhost:3001',
      path: '/api/v1/internal/accounts/' + encodeURIComponent(id), timeoutMs: 2000,
    });
    return result.data?.id === id && typeof result.data.name === 'string' ? result.data.name.trim() || null : null;
  } catch {
    return null;
  }
}

type Row = { accountId: string; orderId?: string | null; customFields?: unknown; issuerSnapshot?: unknown; status?: string; issuedAt?: Date | null };
function metadata(row: Row) {
  const fields = row.customFields as { buyer?: { name?: unknown }; legalEntityId?: unknown } | null;
  return {
    name: typeof fields?.buyer?.name === 'string' ? fields.buyer.name.trim() : '',
    issuer: typeof fields?.legalEntityId === 'string' ? fields.legalEntityId : null,
  };
}

export async function invoiceLabels<T extends Row>(db: FinancePrisma, tenantId: string, rows: T[]) {
  if (!rows.length) return [];
  const orderIds = rows.flatMap(row => row.orderId ? [row.orderId] : []);
  const [issuers, orders] = await Promise.all([
    db.legalEntity.findMany({ where: { tenantId, isActive: true }, select: { id: true, isDefault: true, legalName: true } }),
    orderIds.length ? db.salesOrder.findMany({ where: { tenantId, id: { in: orderIds } }, select: { id: true, orderNumber: true } }) : [],
  ]);
  const names = new Map<string, string | null>();
  const ids = [...new Set(rows.filter(row => !metadata(row).name).map(row => row.accountId))];
  // Keep a CRM outage from holding a paginated finance request open indefinitely.
  const deadline = Date.now() + 2000;
  await Promise.all(Array.from({ length: Math.min(ids.length, 6) }, async () => {
    while (ids.length && Date.now() < deadline) {
      const id = ids.pop()!;
      names.set(id, await customerLabel(tenantId, id));
    }
  }));
  return rows.map(row => {
    const { name, issuer } = metadata(row);
    return { ...row, accountName: name || names.get(row.accountId) || null,
      orderNumber: orders.find(order => order.id === row.orderId)?.orderNumber ?? null,
      issuerName: row.issuedAt || (row.status && row.status !== 'DRAFT')
        ? recordedIssuer(row.issuerSnapshot).legalName
        : issuers.find(entity => issuer ? entity.id === issuer : entity.isDefault)?.legalName ?? null };
  });
}
