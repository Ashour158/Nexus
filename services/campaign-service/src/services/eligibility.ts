import { callInternalService, NexusError } from '@nexus/service-utils';
import type { MemberInput } from './members.service.js';

export async function approvedAddress(tenantId: string, kind: 'CONTACT' | 'LEAD', id: string) {
  const record = await callInternalService<{data: {email?: string; doNotEmail?: boolean}}>({
    tenantId, service: 'crm-service', baseUrl: process.env.CRM_SERVICE_URL ?? 'http://crm-service:3001',
    path: '/api/v1/internal/reporting/recipient/' + kind + '/' + encodeURIComponent(id),
  }).catch((error: {status?: number}) => {
    if (error.status === 404) return null;
    throw new NexusError('CONSENT_UNAVAILABLE', 'Consent could not be checked. Try again later.', 503);
  });
  return record?.data?.doNotEmail === false ? record.data.email?.trim().toLowerCase() : undefined;
}

// Validate before acquiring campaign locks. Fail the entire import if any
// recipient is ineligible, and re-check again at the delivery boundary.
export async function ineligibleAddresses(tenantId: string, members: MemberInput[]) {
  const blocked: string[] = [];
  for (let start = 0; start < members.length; start += 4) {
    const eligible = await Promise.all(members.slice(start, start + 4).map(async member => {
      const email = await approvedAddress(tenantId, member.entityType, member.entityId);
      return !!email && email === member.email.trim().toLowerCase();
    }));
    eligible.forEach((ok, index) => {
      if (!ok) blocked.push(members[start + index].email.trim().toLowerCase());
    });
  }
  return blocked;
}

export async function checkAudience(tenantId: string, members: MemberInput[]) {
  if ((await ineligibleAddresses(tenantId, members)).length) {
      throw new NexusError('AUDIENCE_INELIGIBLE', 'Remove recipients without a matching address and verified email permission.', 422);
  }
}
