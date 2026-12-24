import { callInternalService } from '@nexus/service-utils';

export async function recipients(tenantId: string, target: string) {
  const result = await callInternalService<{ data: { userIds: string[] } }>({
    tenantId, service: 'auth-service', baseUrl: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000',
    path: '/api/v1/internal/workflow-recipients', method: 'POST', body: { target }, timeoutMs: 5000,
  });
  const ids = result.data.userIds;
  if (!ids?.length) throw new Error('Select an active recipient or role in this workspace.');
  return ids;
}

export function renderText(value: string, record: Record<string, unknown>) {
  return value.replace(/\{\{\s*trigger\.([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const field = Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
    return ['string', 'boolean', 'number'].includes(typeof field) ? String(field) : '';
  }).trim();
}

export function eventLink(record: Record<string, unknown>) {
  for (const key of ['deal', 'lead', 'account', 'contact', 'ticket', 'quote', 'invoice']) {
    const id = record[key + 'Id'] || (record.entityType === key ? record.entityId ?? record.id : undefined);
    if (typeof id === 'string' && id) return { entityType: key, entityId: id, actionUrl: '/' + key + 's/' + encodeURIComponent(id) };
  }
  return undefined;
}
