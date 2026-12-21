import { callInternalService } from '@nexus/service-utils';

type Execution = { id: string; stepType: string; status: string; result: string | null };
export async function readReceipts(tenantId: string, rows: Execution[]) {
  const ids = rows.filter(r => r.stepType === 'EMAIL' && r.result?.startsWith('queued:')).map(r => r.id);
  const receipts = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 200) {
    const response = await callInternalService<{ data: { executionId: string; status: string }[] }>({
      service: 'comm-service', baseUrl: process.env.COMM_SERVICE_URL ?? 'http://localhost:3002',
      path: '/api/v1/internal/outbox/cadence-receipts', method: 'POST', tenantId,
      body: { executionIds: ids.slice(i, i + 200) },
    });
    for (const item of response.data) receipts.set(item.executionId, item.status);
  }
  return receipts;
}

export function emailOutcomes(rows: Execution[], receipts: Map<string, string>) {
  const counts = { reported: 0, accepted: 0, delivered: 0, bounced: 0, suppressed: 0, failed: 0,
    queued: 0, held: 0, unknown: 0, skipped: 0, pending: 0 };
  for (const row of rows) {
    if (row.stepType !== 'EMAIL') continue;
    if (row.status === 'FAILED') counts.failed++;
    else if (row.status === 'SKIPPED') {
      if (row.result === 'contact opted out of email') counts.suppressed++;
      else counts.skipped++;
    } else if (row.result?.startsWith('mailbox:')) counts.accepted++;
    else if (row.status !== 'EXECUTED') counts.pending++;
    else if (row.result === 'Sent' || !row.result) counts.reported++;
    else {
      switch (receipts.get(row.id)) {
        case 'SENT': counts.accepted++; break;
        case 'DELIVERED': counts.delivered++; break;
        case 'BOUNCED': counts.bounced++; break;
        case 'SUPPRESSED': counts.suppressed++; break;
        case 'HELD': counts.held++; break;
        case 'FAILED': counts.failed++; break;
        case 'QUEUED': case 'PROCESSING': counts.queued++; break;
        default: counts.unknown++;
      }
    }
  }
  return counts;
}
