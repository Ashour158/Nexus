import { callInternalService } from '@nexus/service-utils';

type Receipt = { run: string; status: string; count: number };
type Job = { id: string; lastRunAt: Date | null; lastError?: string | null; recipients: string[] };

export function describeDelivery(rows: Receipt[], requested: number) {
  let accepted = 0, failed = 0, waiting = 0;
  for (const { status, count } of rows) {
    if (!Number.isSafeInteger(count) || count < 1) return 'Delivery status unavailable';
    if (['SENT', 'DELIVERED'].includes(status)) accepted += count;
    else if (['QUEUED', 'PROCESSING', 'SENDING'].includes(status)) waiting += count;
    else failed += count;
  }
  const recorded = accepted + failed + waiting;
  if (!recorded) return 'Delivery status unavailable';
  if (recorded > requested) return 'Unexpected message count. Check delivery before retrying.';
  return [accepted + ' of ' + requested + ' accepted by mail server',
    failed && failed + ' failed or withheld', waiting && waiting + ' pending',
    recorded < requested && (requested - recorded) + ' unconfirmed'].filter(Boolean).join(' · ');
}

// Only called after report ownership is established. Never return addresses,
// provider errors or message bodies from the communication service.
export async function withDeliveryStatus<T extends Job>(tenantId: string, model: 'bi' | 'saved', schedules: T[]) {
  const key = (s: T) => model + ':' + s.id + ':' + s.lastRunAt?.getTime();
  const runs = schedules.filter(s => s.lastRunAt && !s.lastError).map(key);
  if (!runs.length) return schedules;
  const groups = new Map<string, Receipt[]>();
  try {
    const result = await callInternalService<{ data: Receipt[] }>({
      service: 'comm-service', baseUrl: (process.env.COMM_SERVICE_URL ?? 'http://localhost:3009').replace(/(?:\/api\/v1)?\/?$/, ''),
      path: '/api/v1/internal/outbox/report-receipts', method: 'POST', tenantId, body: { runs },
    });
    for (const row of result.data) {
      const list = groups.get(row.run) ?? [];
      list.push(row);
      groups.set(row.run, list);
    }
  } catch { groups.clear(); }
  return schedules.map(s => !s.lastRunAt || s.lastError ? s : {
    ...s, deliveryStatus: describeDelivery(groups.get(key(s)) ?? [], new Set(s.recipients).size),
  });
}
