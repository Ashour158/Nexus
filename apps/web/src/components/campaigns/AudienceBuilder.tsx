'use client';

import { useMarketingCopy } from '@/components/campaigns/use-marketing-copy';

import { useState } from 'react';
import { RecordPicker } from '@/components/crm/record-picker';
import { CRMCard } from '@/components/ui/crm';
import { Button } from '@/components/ui/button';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { useAddCampaignMembers, type CampaignMember, type MemberEntity, type MemberInput } from '@/hooks/use-campaigns';
import { notify } from '@/lib/toast';

type Person = {
  id: string; email?: string | null; city?: string; country?: string; ownerId?: string; tags?: string[];
  customFields?: { language?: unknown; preferredLanguage?: unknown }; status?: string;
  doNotContact?: boolean; doNotEmail?: boolean; gdprConsent?: boolean; isActive?: boolean; convertedAt?: string;
};
type Segment = { language?: string; ownerId: string; location: string; product: string; entityType: MemberEntity };
const initial: Segment = { language: '', ownerId: '', location: '', product: '', entityType: 'CONTACT' };
const field = 'mt-1 w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm';
const normalized = (value?: string | null) => value?.trim().toLowerCase() || '';

export function selectAudience(people: Person[], segment: Segment, existing: CampaignMember[], addresses: string[]) {
  const members: MemberInput[] = [];
  const seen = new Set(existing.map(m => normalized(m.email)));
  const identities = new Set(existing.filter(m => m.entityType === segment.entityType).map(m => m.entityId));
  const requested = new Set(addresses);
  const counts = new Map<string, number>();
  for (const person of people) {
    const email = normalized(person.email);
    counts.set(email, (counts.get(email) || 0) + 1);
  }
  const reasons = { invalid: 0, ambiguous: 0, inactive: 0, consent: 0, existing: 0, missing: 0, suppressed: 0 };
  for (const person of people) {
    const email = normalized(person.email);
    const language = person.customFields?.preferredLanguage ?? person.customFields?.language;
    if ((segment.language && normalized(typeof language === 'string' ? language : '') !== normalized(segment.language))
      || (requested.size && !requested.has(email)) || (segment.ownerId && segment.ownerId !== person.ownerId)
      || (segment.location && ![normalized(person.city), normalized(person.country)].includes(normalized(segment.location)))
      || (segment.product && !person.tags?.map(normalized).includes(normalized(segment.product)))) continue;
    if (email.length > 254 || !/^[^@\s.]+(?:\.[^@\s.]+)*@[^@\s.]+(?:\.[^@\s.]+)+$/.test(email)) { reasons.invalid++; continue; }
    if (counts.get(email) !== 1) { reasons.ambiguous++; continue; }
    if (person.convertedAt || person.status === 'CONVERTED' || person.isActive === false) { reasons.inactive++; continue; }
    if (person.doNotEmail || person.doNotContact) { reasons.consent++; continue; }
    if (seen.has(email) || identities.has(person.id)) { reasons.existing++; continue; }
    members.push({ entityType: segment.entityType, entityId: person.id, email });
    seen.add(email);
  }
  reasons.missing = [...requested].filter(email => !counts.has(email)).length;
  return { members, reasons, excluded: Object.values(reasons).reduce((n, v) => n + v, 0) };
}

export function AudienceBuilder({ campaignId, existing }: { campaignId: string; existing: CampaignMember[] }) {
  const { tr } = useMarketingCopy();
  const add = useAddCampaignMembers();
  const tenant = useAuthStore(s => s.tenantId);
  const user = useAuthStore(s => s.userId);
  const key = 'campaign-segment:' + tenant + ':' + user;
  const [segment, setSegment] = useState(initial);
  const [entityId, setEntityId] = useState('');
  const [emails, setEmails] = useState('');
  const [preview, setPreview] = useState<ReturnType<typeof selectAudience>>();
  const [loading, setLoading] = useState(false);
  function edit(next: Partial<Segment>) {
    setSegment({ ...segment, ...next });
    setPreview(undefined);
  }
  const contact = segment.entityType === 'CONTACT';
  async function review(single: boolean) {
    setLoading(true);
    setPreview(undefined);
    try {
      const path = contact ? '/contacts' : '/leads';
      const people: Person[] = [];
      if (single) people.push(await apiClients.crm.get<Person>(path + '/' + entityId));
      else {
        for (let page = 1; ; page++) {
          const batch = await apiClients.crm.get<{ data: Person[]; totalPages: number }>(path,
            { params: { page, limit: 100, ownerId: segment.ownerId || undefined } });
          people.push(...batch.data);
          if (page >= batch.totalPages || (!batch.totalPages && batch.data.length < 100)) break;
        }
      }
      const selection = selectAudience(people, single ? { ...initial, entityType: segment.entityType } : segment,
        existing, single ? [] : emails.split(/[,\n]/).map(normalized).filter(Boolean));
      const blocked = new Set<string>();
      const denied = new Set<string>();
      for (let i = 0; i < selection.members.length; i += 100) {
        const excluded = await apiClients.campaigns.post<{ denied: string[]; suppressed: string[] }>('/campaigns/' + campaignId + '/members/exclusions',
          { members: selection.members.slice(i, i + 100) });
        excluded.denied.forEach(email => denied.add(email));
        excluded.suppressed.forEach(email => blocked.add(email));
      }
      const members = selection.members.filter(m => !blocked.has(m.email) && !denied.has(m.email));
      const removed = selection.members.length - members.length;
      setPreview({ members, reasons: { ...selection.reasons, consent: selection.reasons.consent + denied.size,
        suppressed: removed - denied.size }, excluded: selection.excluded + removed });
    } catch { notify.error(tr('Unable to verify this audience. Retry the preview.')); }
    finally { setLoading(false); }
  }
  function restore() {
    try {
      const saved = localStorage.getItem(key);
      if (!saved) { notify.error(tr('No segment saved on this browser.')); return; }
      edit(JSON.parse(saved));
      setEntityId('');
      setEmails('');
    } catch { notify.error(tr('Saved filters are unavailable.')); }
  }
  return <CRMCard title={tr('Build audience')}>
    <fieldset className="space-y-3 text-sm" disabled={loading || add.isPending}>
      <label className="block">{tr('Record type')}
        <select className={field} value={segment.entityType} onChange={e => {
          edit({ entityType: e.target.value as MemberEntity }); setEntityId('');
        }}><option value="CONTACT">{tr('Contacts')}</option><option value="LEAD">{tr('Leads')}</option></select>
      </label>
      <p>{tr('Only people with verified email consent can be added.')}</p>
      <RecordPicker key={segment.entityType} field={contact ? 'contactId' : 'leadId'} value={entityId}
        onChange={id => { setEntityId(id); setPreview(undefined); }} />
      <Button variant="secondary" disabled={!entityId} onClick={() => void review(true)}>{tr('Preview one member')}</Button>
      <details><summary className="cursor-pointer font-semibold">{tr('Filter a segment or paste emails')}</summary>
        <div className="mt-3 space-y-3">
          <RecordPicker field="ownerId" value={segment.ownerId} onChange={ownerId => edit({ ownerId })} />
          <label className="block">{tr('City or country')}<input className={field} value={segment.location} onChange={e => edit({ location: e.target.value })} /></label>
          <label className="block">{tr('Preferred language')}
            <input className={field} value={segment.language ?? ''} placeholder={tr('Exact CRM language code, for example ar')}
              onChange={e => edit({ language: e.target.value })} />
          </label>
          <label className="block">{tr('Product tag')}<input className={field} value={segment.product} onChange={e => edit({ product: e.target.value })} /></label>
          <div className="flex gap-3">
            <button type="button" className="text-primary" onClick={() => {
              try { localStorage.setItem(key, JSON.stringify(segment)); notify.success(tr('Filters saved on this browser')); }
              catch { notify.error(tr('Could not save filters')); }
            }}>{tr('Save filters')}</button>
            <button type="button" className="text-primary" onClick={restore}>{tr('Load saved filters')}</button>
          </div>
          <label className="block">{tr('Limit to email addresses (optional)')}
            <textarea className={field} value={emails} onChange={e => { setEmails(e.target.value); setPreview(undefined); }} placeholder={tr('One email address per line')} />
          </label>
          <Button variant="secondary" onClick={() => void review(false)}>{tr('Preview matching records')}</Button>
        </div>
      </details>
      {loading && <p role="status">{tr('Checking CRM records and exclusions…')}</p>}
      {preview && <div className="space-y-2 border-t border-outline-variant pt-3" aria-live="polite">
        <p>{preview.members.length + preview.excluded - preview.reasons.missing} {tr('matched')} · {preview.members.length} {tr('eligible')} · {preview.excluded - preview.reasons.missing} {tr('excluded')}</p>
        <ul className="grid grid-cols-2 gap-1 text-xs">
          {Object.entries(preview.reasons).map(([reason, n]) => <li key={reason}>{n} {tr(({
            invalid: 'invalid addresses', ambiguous: 'ambiguous addresses', inactive: 'inactive or converted',
            consent: 'consent exclusions', existing: 'already members', missing: 'addresses not found', suppressed: 'unsubscribed or bounced',
          } as Record<string, string>)[reason])}</li>)}
        </ul>
        <p className="text-xs">{tr('Delivery checks consent again. Launch freezes the recipient list.')}</p>
        {preview.members.slice(0, 4).map(m => <p className="break-all" key={m.entityId}>{m.email}</p>)}
        {preview.members.length > 5000 ? <p>{tr('Narrow the segment to 5,000 or fewer recipients.')}</p> :
          <Button disabled={!preview.members.length} onClick={() => add.mutate(
            { id: campaignId, members: preview.members, bulk: preview.members.length > 1 },
            { onSuccess: () => { setPreview(undefined); setEntityId(''); setEmails(''); } }
          )}>{tr('Add')} {preview.members.length} {tr('members')}</Button>}
      </div>}
    </fieldset>
  </CRMCard>;
}
