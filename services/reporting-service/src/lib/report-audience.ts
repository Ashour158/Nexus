import { callInternalService, checkPermission } from '@nexus/service-utils';
import { validateReportSpec } from './report-spec.js';

export type Actor = { sub: string; roles: string[]; permissions: string[] };
type Member = Actor & { email: string | null };
type Schedule = {
  tenantId: string; recipients: string[];
  report: { tenantId: string | null; ownerId: string | null; isShared: boolean };
};

export function selectAudience(schedule: Schedule, members: Member[], spec?: unknown) {
  const owner = members.find(actor => actor.sub === schedule.report.ownerId);
  const datasets = spec ? validateReportSpec(spec).spec : null;
  const resources: Record<string, string> = {
    revenue: 'deals', orders: 'quotes', commissions: 'commission', subscriptions: 'billing',
  };
  function permitted(actor: Actor) {
    const has = (p: string) => checkPermission(actor.permissions, p);
    if (!has('analytics:export') || !has('analytics:read')) return false;
    if (!spec) return has('settings:read');
    if (!datasets) return false;
    return [datasets, ...(datasets.joins ?? [])].every(({ dataset }) =>
      !((resources[dataset] ?? dataset) === 'deals' && actor.roles.includes('READ_ONLY')) &&
      has((resources[dataset] ?? dataset) + ':read:all'));
  }
  if (!owner || !permitted(owner)) throw new Error('Report owner access revoked');
  const selected = new Map<string, Member>();
  for (const email of schedule.recipients) {
    const matches = members.filter(actor => actor.email?.toLowerCase() === email.trim().toLowerCase());
    const user = matches[0];
    if (matches.length !== 1 || !user || !permitted(user)) continue;
    if (!schedule.report.isShared && user.sub !== owner.sub) continue;
    selected.set(user.sub, user);
  }
  if (!selected.size) throw new Error('No eligible report recipients');
  const recipients = [...selected.values()].map(user => user.email!);
  const recipientIds = [...selected.keys()];
  selected.set(owner.sub, owner);
  const audience = [...selected.values()].map(({ sub, permissions, roles }) => ({ sub, permissions, roles }));
  return { recipients, audience, recipientIds };
}

export async function resolveAudience(schedule: Schedule, spec?: unknown) {
  const { tenantId, recipients, report } = schedule;
  if (report.tenantId !== tenantId || !report.ownerId) throw new Error('Report ownership could not be verified');
  const response = await callInternalService<{ data: Member[] }>({
    service: 'auth-service', baseUrl: (process.env.AUTH_SERVICE_URL ?? 'http://localhost:3000').replace(/(?:\/api\/v1)?\/?$/, ''),
    path: '/api/v1/internal/report-audience', method: 'POST', tenantId, body: { ownerId: report.ownerId, recipients },
  });
  return selectAudience(schedule, response.data, spec);
}

export async function verifiedRecipients(schedule:Schedule,spec?:unknown){
  const recipients=Array.from(new Set(schedule.recipients.map(s=>s.trim().toLowerCase())));
  if(!recipients.length||recipients.length>100)return null;
  try{
    const result=await resolveAudience({...schedule,recipients},spec);
    return result.recipients.length===recipients.length?result.recipients:null;
  }catch{return null;}
}
