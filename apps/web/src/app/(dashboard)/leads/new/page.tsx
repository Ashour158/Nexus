'use client';

import { CustomerAccountPicker, type CustomerKind } from '@/components/crm/CustomerAccountPicker';
import { useUnsavedForm } from '@/hooks/use-unsaved-form';
import { useI18n } from '@/i18n/provider';
import { useExpiryDraft } from '@/hooks/use-expiry-draft';
import { memberLabel } from '@/lib/member-label';
import { RecordFields } from '@/components/crm/record-fields';

import { DuplicateWarning } from '@/components/crm/DuplicateWarning';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowLeft, CheckCircle2, FileText, ShieldCheck, Target, UserPlus } from 'lucide-react';
import type { CreateLeadInput } from '@nexus/validation';
import { leadHandoff, useCreateLead } from '@/hooks/use-leads';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { isAxiosError } from 'axios';
import {
  CRMCard,
  CRMFieldGrid,
  CRMFormSection,
  CRMMetricCard,
  CRMMetricGrid,
  CRMPageHeader,
  CRMSidePanel,
} from '@/components/ui/crm';

type LeadSource =
  | 'MANUAL'
  | 'IMPORT'
  | 'WEB_FORM'
  | 'EMAIL_CAMPAIGN'
  | 'SOCIAL_MEDIA'
  | 'PAID_ADS'
  | 'REFERRAL'
  | 'PARTNER'
  | 'CHAT'
  | 'EVENT'
  | 'OTHER';

type LeadRating = 'HOT' | 'WARM' | 'COLD';

type LeadDraft = {
  customerKind: CustomerKind;
  linkedAccountId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  jobTitle: string;
  ownerId: string;
  assignmentMode: 'auto' | 'manual';
  country: string;
  city: string;
  routingRegion: string;
  routingPostalCode: string;
  source: LeadSource;
  rating: LeadRating;
  industry: string;
  website: string;
  annualRevenue: string;
  employeeCount: string;
  tags: string;
  notes: string;
  gdprConsent: boolean;
  doNotContact: boolean;
};

const SOURCE_OPTIONS: Array<{ value: LeadSource; label: string }> = [
  { value: 'MANUAL', label: 'Manual' },
  { value: 'WEB_FORM', label: 'Web Form' },
  { value: 'EMAIL_CAMPAIGN', label: 'Email Campaign' },
  { value: 'SOCIAL_MEDIA', label: 'Social Media' },
  { value: 'PAID_ADS', label: 'Paid Ads' },
  { value: 'REFERRAL', label: 'Referral' },
  { value: 'PARTNER', label: 'Partner' },
  { value: 'CHAT', label: 'Chat' },
  { value: 'EVENT', label: 'Event' },
  { value: 'IMPORT', label: 'Import' },
  { value: 'OTHER', label: 'Other' },
];

const RATING_OPTIONS: Array<{ value: LeadRating; label: string }> = [
  { value: 'HOT', label: 'Hot' },
  { value: 'WARM', label: 'Warm' },
  { value: 'COLD', label: 'Cold' },
];

const initialDraft: LeadDraft = {
  customerKind: 'ORGANIZATION',
  linkedAccountId: '',
  firstName: '',
  lastName: '',
  email: '',
  phone: '',
  company: '',
  jobTitle: '',
  ownerId: '',
  assignmentMode: 'auto',
  country: '',
  city: '',
  routingRegion: '',
  routingPostalCode: '',
  source: 'MANUAL',
  rating: 'COLD',
  industry: '',
  website: '',
  annualRevenue: '',
  employeeCount: '',
  tags: '',
  notes: '',
  gdprConsent: false,
  doNotContact: false,
};

export default function NewLeadPage() {
  const { t } = useI18n();
  const router = useRouter();
  const draftGuard = useUnsavedForm();
  const createLead = useCreateLead();
  const users = useUsers({ forLead: true });
  const currentUserId = useAuthStore((s) => s.userId);
  const [matches, setMatches] = useState<Array<{ id: string; firstName: string; lastName: string; matchReason: string }>>([]);
  const [custom,setCustom]=useState<Record<string,unknown>>({});
  const [draft, setDraft] = useState<LeadDraft>(initialDraft);
  useExpiryDraft(() => ({draft, custom}), saved => {
    setDraft({...initialDraft, ...saved.draft});
    setCustom(saved.custom);
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const ownerOptions = useMemo(() => {
    const loaded = users.data?.data ?? [];
    return loaded.map((user) => ({ value: user.id, label: memberLabel(user) }));
  }, [users.data]);

  // Default the owner to the signed-in user once the store hydrates, so a lead is
  // always creatable without hunting the dropdown (replaces the old 'dev-admin'
  // placeholder that was an invalid owner id in production).
  useEffect(() => {
    if (!draft.ownerId && currentUserId) {
      setDraft((prev) => (prev.ownerId ? prev : { ...prev, ownerId: currentUserId }));
    }
  }, [currentUserId, draft.ownerId]);

  function update<K extends keyof LeadDraft>(key: K, value: LeadDraft[K]) {
    setMatches([]);
    setDraft((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function validate() {
    const next: Record<string, string> = {};
    if (draft.customerKind === 'ORGANIZATION' && !draft.linkedAccountId) {
      next.linkedAccountId = 'Select or create a business account before saving this lead.';
    }
    if (!draft.firstName.trim()) next.firstName = t('dailySales.Firstnameisrequired', undefined, 'First name is required');
    if (!draft.lastName.trim()) next.lastName = t('dailySales.Lastnameisrequired', undefined, 'Last name is required');
    if (!draft.ownerId.trim()) next.ownerId = t('dailySales.Ownerisrequired', undefined, 'Owner is required');
    if (draft.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email.trim())) {
      next.email = t('dailySales.Enteravalidemailaddress', undefined, 'Enter a valid email address');
    }
    if (draft.website.trim() && !/^https?:\/\/.+\..+/.test(draft.website.trim())) {
      next.website = t('dailySales.UseafullURLforexamplehttpsexamplecom', undefined, 'Use a full URL, for example https://example.com');
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  const auto = draft.assignmentMode === 'auto' && draft.source !== 'IMPORT';

  function buildPayload(): CreateLeadInput & { assignmentMode: 'auto' | 'manual' } {
    return {
      firstName: draft.firstName.trim(),
      lastName: draft.lastName.trim(),
      ownerId: auto ? currentUserId ?? draft.ownerId : draft.ownerId,
      assignmentMode: auto ? 'auto' : 'manual',
      city: draft.city.trim() || undefined,
      country: draft.country.trim() || undefined,
      email: draft.email.trim() || undefined,
      phone: draft.phone.trim() || undefined,
      company: draft.company.trim() || undefined,
      jobTitle: draft.jobTitle.trim() || undefined,
      source: draft.source,
      rating: draft.rating,
      industry: draft.industry.trim() || undefined,
      website: draft.website.trim() || undefined,
      annualRevenue: draft.annualRevenue ? Number(draft.annualRevenue) : undefined,
      employeeCount: draft.employeeCount ? Number(draft.employeeCount) : undefined,
      tags: draft.tags
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
      customFields: { ...custom, ...(draft.notes.trim() && {notes:draft.notes.trim()}),
        routingRegion: draft.routingRegion?.trim() || undefined,
        routingPostalCode: draft.routingPostalCode?.trim() || undefined,
        customerKind: draft.customerKind, linkedAccountId:draft.linkedAccountId || undefined },
      gdprConsent: draft.gdprConsent,
      doNotContact: draft.doNotContact,
    };
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validate()) return;
    createLead.mutate(buildPayload(), {
      onSuccess: (lead) => { draftGuard.saved(); router.push(leadHandoff(lead, currentUserId, useAuthStore.getState().isAdmin())
        ? '/leads' : '/leads/' + encodeURIComponent(lead.id)); },
      onError: (error) => {
        if (!isAxiosError(error) || error.response?.status !== 409) return;
        const conflicts = error.response.data?.error?.details?.duplicates;
        if (Array.isArray(conflicts)) setMatches(conflicts.filter(row => typeof row?.id === 'string'));
      },
    });
  }

  return (
    <div className="space-y-3">
      <CRMPageHeader
        eyebrow={t('dailySales.LeadIntake', undefined, 'Lead intake')}
        icon={Target}
        title={t('dailySales.Createlead', undefined, 'Create lead')}
        description={t('dailySales.Createacleancodedleadrecordwithownershipso', undefined, 'Create a clean, coded lead record with ownership, source, consent, and qualification context ready for routing.')}
        actions={
          <Link
            href="/leads"
            className="inline-flex h-11 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface transition hover:bg-surface-container-low"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('dailySales.BacktoLeads', undefined, 'Back to Leads')}
          </Link>
        }
        metrics={
          <CRMMetricGrid>
            <CRMMetricCard icon={UserPlus} label={t('dailySales.Record', undefined, 'Record')} value={t('dailySales.Lead', undefined, 'Lead')} note={t('dailySales.createscodedCRMitem', undefined, 'creates coded CRM item')} />
            <CRMMetricCard icon={ShieldCheck} label={t('dailySales.Consent', undefined, 'Consent')} value={draft.gdprConsent ? t('dailySales.Yes', undefined, 'Yes') : t('dailySales.No', undefined, 'No')} note={t('dailySales.privacycaptured', undefined, 'privacy captured')} tone={draft.gdprConsent ? 'emerald' : 'amber'} />
            <CRMMetricCard icon={CheckCircle2} label={t('dailySales.Owner', undefined, 'Owner')} value={auto ? t('dailySales.Auto', undefined, 'Auto') : draft.ownerId ? t('dailySales.Set', undefined, 'Set') : t('dailySales.Open', undefined, 'Open')} note={t('dailySales.routingready', undefined, 'routing ready')} />
            <CRMMetricCard icon={FileText} label={t('dailySales.Rating', undefined, 'Rating')} value={t('dailySales.' + draft.rating[0] + draft.rating.slice(1).toLowerCase(), undefined, draft.rating)} note={t('dailySales.Scorecalculatedonsave', undefined, 'Score calculated on save')} />
          </CRMMetricGrid>
        }
      />

      {matches.length > 0 && (
        <section role="alert" className="rounded-lg border border-warning bg-warning-container p-4 text-sm">
          <strong>{t('dailySales.PossiblematchesfoundNonewleadwascreated', undefined, 'Possible matches found. No new lead was created.')}</strong>
          <p>{t('dailySales.Openanexistingrecordorcorrectthedetailsbel', undefined, 'Open an existing record or correct the details below.')}</p>
          {matches.map(match => (
            <Link key={match.id} className="mt-2 block underline" href={'/leads/' + encodeURIComponent(match.id)}>
              {match.firstName} {match.lastName} · matched by {match.matchReason}
            </Link>
          ))}
        </section>
      )}
      <form onChangeCapture={draftGuard.changed} onSubmit={onSubmit} className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-3">
          <CRMFormSection
            title={t('dailySales.Identity', undefined, 'Identity')}
            description={t('dailySales.Requiredfieldsarekeptminimalsosalesteamsca', undefined, 'Required fields are kept minimal so sales teams can capture quickly without losing quality.')}
          >
            <CRMFieldGrid>
              <TextField label={t('dailySales.Firstname', undefined, 'First name')} required value={draft.firstName} error={errors.firstName} onChange={(value) => update('firstName', value)} />
              <TextField label={t('dailySales.Lastname', undefined, 'Last name')} required value={draft.lastName} error={errors.lastName} onChange={(value) => update('lastName', value)} />
              <TextField label={t('dailySales.Email', undefined, 'Email')} type="email" value={draft.email} error={errors.email} onChange={(value) => update('email', value)} />
              <TextField label={t('dailySales.Phone', undefined, 'Phone')} value={draft.phone} onChange={(value) => update('phone', value)} />
            </CRMFieldGrid>
            <DuplicateWarning type="lead" firstName={draft.firstName} lastName={draft.lastName} email={draft.email} phone={draft.phone} />
          </CRMFormSection>

          <CRMFormSection
            title={t('dailySales.Companyandqualification', undefined, 'Company and qualification')}
            description={t('dailySales.Usefirmographicandsourcedetailstodriveassi', undefined, 'Use firmographic and source details to drive assignment, scoring, reports, and follow-up.')}
          >
            <CRMFieldGrid>
              <label className="text-sm font-medium">Customer type
                <select className="mt-1 block w-full rounded-md border border-outline-variant bg-surface p-2" value={draft.customerKind}
                  onChange={e=>setDraft({...draft,customerKind:e.target.value as CustomerKind,company:'',linkedAccountId:'',industry:'',website:'',city:'',country:'',routingRegion:'',routingPostalCode:''})}>
                  <option value="ORGANIZATION">Business (B2B)</option>
                  <option value="INDIVIDUAL">Individual (B2C)</option>
                </select>
              </label>
              {draft.customerKind==='ORGANIZATION' && <CustomerAccountPicker kind="ORGANIZATION"
                selected={draft.linkedAccountId ? draft.company : ''} suggestedName={draft.company}
                onPick={row=>setDraft(prev=>({...prev,linkedAccountId:row?.id ?? '',company:row?.name ?? '',
                  routingRegion:row?.billingState ?? '',routingPostalCode:row?.zipCode ?? row?.billingPostalCode ?? '',
                  industry:row?.industry ?? '',website:row?.website ?? '',country:row?.country ?? '',city:row?.city ?? ''}))}/>}
              {draft.customerKind==='ORGANIZATION' && !draft.linkedAccountId && errors.linkedAccountId &&
                <p role="alert" className="text-sm text-error">{errors.linkedAccountId}</p>}
              <TextField label={t('dailySales.Jobtitle', undefined, 'Job title')} value={draft.jobTitle} onChange={(value) => update('jobTitle', value)} />
              <SelectField label={t('dailySales.Source', undefined, 'Source')} value={draft.source} options={SOURCE_OPTIONS.map(item => ({...item,label:t('dailySales.' + item.label.replaceAll(' ', ''),undefined,item.label)}))} onChange={(value) => update('source', value as LeadSource)} />
              <SelectField label={t('dailySales.Rating', undefined, 'Rating')} value={draft.rating} options={RATING_OPTIONS.map(item => ({...item,label:t('dailySales.' + item.label.replaceAll(' ', ''),undefined,item.label)}))} onChange={(value) => update('rating', value as LeadRating)} />
              <TextField label={t('dailySales.Country', undefined, 'Country')} value={draft.country} hint={t('dailySales.Usedforterritorymatching', undefined, 'Used for territory matching')} onChange={(value) => update('country', value)} />
              <TextField label="State or governorate" value={draft.routingRegion ?? ''} onChange={value=>update('routingRegion', value)} />
              <TextField label="Postal code" value={draft.routingPostalCode ?? ''} onChange={value=>update('routingPostalCode', value)} />
              <TextField label={t('dailySales.City', undefined, 'City')} value={draft.city} onChange={(value) => update('city', value)} />
              <TextField label={t('dailySales.Industry', undefined, 'Industry')} value={draft.industry} onChange={(value) => update('industry', value)} />
              <TextField label={t('dailySales.Website', undefined, 'Website')} value={draft.website} error={errors.website} onChange={(value) => update('website', value)} />
              <TextField label={t('dailySales.Annualrevenue', undefined, 'Annual revenue')} type="number" value={draft.annualRevenue} onChange={(value) => update('annualRevenue', value)} />
              <TextField label={t('dailySales.Employeecount', undefined, 'Employee count')} type="number" value={draft.employeeCount} onChange={(value) => update('employeeCount', value)} />
            </CRMFieldGrid>
          </CRMFormSection>

          <CRMFormSection
            title={t('dailySales.Routingandgovernance', undefined, 'Routing and governance')}
            description={t('dailySales.Everyleadshouldhavearesponsibleownerandcle', undefined, 'Every lead should have a responsible owner and clear communication permissions.')}
          >
            <CRMFieldGrid>
              {draft.source !== 'IMPORT' && (
                <SelectField label={t('dailySales.Assignment', undefined, 'Assignment')} required value={draft.assignmentMode} options={[
                  { value: 'auto', label: t('dailySales.Autoroute', undefined, 'Auto-route') }, { value: 'manual', label: t('dailySales.Assignexplicitly', undefined, 'Assign explicitly') },
                ]} onChange={value => update('assignmentMode', value === 'manual' ? 'manual' : 'auto')} />
              )}
              {auto ? (
                <p className="text-sm text-on-surface-variant">{t('dailySales.Wellcheckassignmentrulesandterritorycapaci', undefined, 'We’ll check assignment rules and territory capacity. If no one matches, you keep custody and the lead appears in Unassigned.')}</p>
              ) : (
                <SelectField label={t('dailySales.Owner', undefined, 'Owner')} required value={draft.ownerId} error={errors.ownerId} options={ownerOptions} onChange={(value) => update('ownerId', value)} />
              )}
              <TextField label={t('dailySales.Tags', undefined, 'Tags')} value={draft.tags} hint={t('dailySales.Commaseparatedforexampleenterprisepriority', undefined, 'Comma separated, for example enterprise, priority')} onChange={(value) => update('tags', value)} />
              <div className="grid gap-3 rounded-lg border border-outline-variant bg-surface-container-low p-4">
                <CheckboxField label={t('dailySales.GDPRconsentcaptured', undefined, 'GDPR consent captured')} checked={draft.gdprConsent} onChange={(value) => update('gdprConsent', value)} />
                <CheckboxField label={t('dailySales.Donotcontact', undefined, 'Do not contact')} checked={draft.doNotContact} onChange={(value) => update('doNotContact', value)} />
              </div>
            </CRMFieldGrid>
            <RecordFields entity="lead" value={custom} onChange={setCustom}/><TextareaField label={t('dailySales.Notes', undefined, 'Notes')} value={draft.notes} onChange={(value) => update('notes', value)} />
          </CRMFormSection>
        </div>

        <div className="space-y-3">
          <CRMSidePanel title={t('dailySales.Creationchecklist', undefined, 'Creation checklist')} description={t('dailySales.Confirmownershipandcontactpreferencesbefor', undefined, 'Confirm ownership and contact preferences before saving.')}>
            <div className="space-y-3 text-sm">
              <CheckItem done={Boolean(draft.firstName && draft.lastName)} label={t('dailySales.Identitycaptured', undefined, 'Identity captured')} />
              <CheckItem done={Boolean(draft.ownerId)} label={auto ? t('dailySales.Autoroutingselected', undefined, 'Auto-routing selected') : t('dailySales.Ownerassigned', undefined, 'Owner assigned')} />
              <CheckItem done={Boolean(draft.source)} label={t('dailySales.Sourceselected', undefined, 'Source selected')} />
              <CheckItem done={draft.gdprConsent || draft.doNotContact} label={t('dailySales.Contactpolicyclear', undefined, 'Contact policy clear')} />
            </div>
          </CRMSidePanel>

          <CRMCard title={t('dailySales.Howscoringworks', undefined, 'How scoring works')}>
            <p className="text-sm text-on-surface-variant">{t('dailySales.Nexuscalculatestheinitialscorefromcontactd', undefined, 'Nexus calculates the initial score from contact details, role, company profile and size. Review the score on the saved lead.')}</p>
          </CRMCard>

          <div className="sticky bottom-4 rounded-xl border border-outline-variant bg-surface p-4 shadow-lg">
            <button
              type="submit"
              disabled={createLead.isPending}
              className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-lg bg-[#4f46e5] px-4 text-sm font-bold text-white transition hover:bg-[#4f46e5] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <UserPlus className="h-4 w-4" />
              {createLead.isPending ? t('dailySales.Creating', undefined, 'Creating...') : t('dailySales.CreateLead', undefined, 'Create Lead')}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}

function TextField({
  label,
  value,
  onChange,
  type = 'text',
  required,
  error,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  required?: boolean;
  error?: string;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className="text-sm font-bold text-on-surface">
        {label} {required ? <span className="text-error">*</span> : null}
      </span>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-2 h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
      />
      {hint && !error ? <p className="mt-1 text-xs text-on-surface-variant">{hint}</p> : null}
      {error ? <p className="mt-1 text-xs font-semibold text-error">{error}</p> : null}
    </label>
  );
}

function TextareaField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="block">
      <span className="text-sm font-bold text-on-surface">{label}</span>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        rows={4}
        className="mt-2 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 py-3 text-sm text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
      />
    </label>
  );
}

function SelectField({
  label,
  value,
  options,
  onChange,
  required,
  error,
}: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
  required?: boolean;
  error?: string;
}) {
  return (
    <label className="block">
      <span className="text-sm font-bold text-on-surface">
        {label} {required ? <span className="text-error">*</span> : null}
      </span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-2 h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none transition focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {error ? <p className="mt-1 text-xs font-semibold text-error">{error}</p> : null}
    </label>
  );
}

function CheckboxField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-3 text-sm font-semibold text-on-surface">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-4 w-4 rounded border-outline-variant text-[#4f46e5] focus:ring-primary/30"
      />
      {label}
    </label>
  );
}

function CheckItem({ done, label }: { done: boolean; label: string }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2">
      <span className={done ? 'text-success' : 'text-outline'}>
        <CheckCircle2 className="h-4 w-4" />
      </span>
      <span className={done ? 'font-semibold text-on-surface' : 'text-on-surface-variant'}>{label}</span>
    </div>
  );
}
