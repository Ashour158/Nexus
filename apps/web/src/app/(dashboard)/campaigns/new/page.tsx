'use client';
import { ModuleGate } from '@/components/layout/module-gate';


import { useWorkspaceLabel } from '@/components/layout/navigation-locale';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Megaphone, Save } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';
import { useCreateCampaign, type CampaignType } from '@/hooks/use-campaigns';
import { CAMPAIGN_TYPES } from '@/components/campaigns/campaign-ui';
import {
  CRMFieldGrid,
  CRMFormSection,
  CRMModuleShell,
  CRMPageHeader,
} from '@/components/ui/crm';

const inputClass =
  'h-11 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30';
const labelClass = 'block text-xs font-bold uppercase tracking-wider text-on-surface-variant';

export default function NewCampaignPage() {
  return <ModuleGate path="/campaigns/new"><NewCampaignPageContent /></ModuleGate>;
}

function NewCampaignPageContent() {
  const tr = useWorkspaceLabel();
  const router = useRouter();
  const userId = useAuthStore((s) => s.userId);
  const create = useCreateCampaign();

  const [name, setName] = useState('');
  const [type, setType] = useState<CampaignType>('EMAIL');
  const [subject, setSubject] = useState('');
  const [fromName, setFromName] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [contentHtml, setContentHtml] = useState('');
  const [scheduledAt, setScheduledAt] = useState('');

  function handleSubmit() {
    if (!name.trim()) {
      notify.error(tr('Campaign name is required'));
      return;
    }
    if (!userId) {
      notify.error(tr('No active user session — cannot set campaign owner'));
      return;
    }
    create.mutate(
      {
        name: name.trim(),
        type,
        subject: subject.trim() || undefined,
        fromName: fromName.trim() || undefined,
        fromEmail: fromEmail.trim() || undefined,
        contentHtml: contentHtml.trim() || undefined,
        // datetime-local yields "YYYY-MM-DDTHH:mm" — promote to ISO for the API.
        scheduledAt: scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        ownerId: userId,
      },
      {
        onSuccess: (campaign) => router.push(`/campaigns/${campaign.id}`),
      }
    );
  }

  return (
    <CRMModuleShell>
      <CRMPageHeader
        eyebrow={tr('Marketing')}
        icon={Megaphone}
        title={tr('New campaign')}
        description={tr('Set up a campaign in DRAFT. You can add members and launch it from the campaign detail page.')}
        actions={
          <Link
            href="/campaigns"
            className="inline-flex h-10 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
          >
            <ArrowLeft className="h-4 w-4" />
            {tr('Back')}
          </Link>
        }
      />

      <CRMFormSection
        title={tr('Campaign details')}
        description={tr('Only a name and type are required. Everything else can be edited later.')}
      >
        <div>
          <label className={labelClass} htmlFor="name">
            {tr('Name')}
          </label>
          <input
            id="name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={tr('Q3 product launch')}
            className={`mt-1 ${inputClass}`}
          />
        </div>

        <CRMFieldGrid>
          <div>
            <label className={labelClass} htmlFor="type">
              {tr('Type')}
            </label>
            <select
              id="type"
              value={type}
              onChange={(e) => setType(e.target.value as CampaignType)}
              className={`mt-1 ${inputClass}`}
            >
              {CAMPAIGN_TYPES.map((t) => (
                <option key={t} value={t}>
                  {tr(t)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelClass} htmlFor="scheduledAt">
              {tr('Scheduled at (optional)')}
            </label>
            <input
              id="scheduledAt"
              type="datetime-local"
              value={scheduledAt}
              onChange={(e) => setScheduledAt(e.target.value)}
              className={`mt-1 ${inputClass}`}
            />
          </div>
        </CRMFieldGrid>

        <div>
          <label className={labelClass} htmlFor="subject">
            {tr('Subject')}
          </label>
          <input
            id="subject"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder={tr('Email subject line')}
            className={`mt-1 ${inputClass}`}
          />
        </div>

        <CRMFieldGrid>
          <div>
            <label className={labelClass} htmlFor="fromName">
              {tr('From name')}
            </label>
            <input
              id="fromName"
              value={fromName}
              onChange={(e) => setFromName(e.target.value)}
              placeholder={tr('Nexus Marketing')}
              className={`mt-1 ${inputClass}`}
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="fromEmail">
              {tr('From email')}
            </label>
            <input
              id="fromEmail"
              type="email"
              value={fromEmail}
              onChange={(e) => setFromEmail(e.target.value)}
              placeholder="marketing@nexuscrm.app"
              className={`mt-1 ${inputClass}`}
            />
          </div>
        </CRMFieldGrid>

        <div>
          <label className={labelClass} htmlFor="content">
            {tr('Content (HTML)')}
          </label>
          <textarea
            id="content"
            value={contentHtml}
            onChange={(e) => setContentHtml(e.target.value)}
            rows={8}
            placeholder={'<h1>' + tr('Hello') + ' {{first_name}}</h1>…'}
            className="mt-1 w-full rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2 font-mono text-sm text-on-surface outline-none focus:border-primary focus:bg-surface focus:ring-2 focus:ring-primary/30"
          />
        </div>

        <div className="flex justify-end gap-2 border-t border-outline-variant pt-4">
          <Link
            href="/campaigns"
            className="inline-flex h-11 items-center gap-2 rounded-lg border border-outline-variant bg-surface px-4 text-sm font-bold text-on-surface-variant hover:bg-surface-container-low"
          >
            {tr('Cancel')}
          </Link>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={create.isPending || !name.trim()}
            className="inline-flex h-11 items-center gap-2 rounded-lg bg-[#4f46e5] px-5 text-sm font-bold text-white hover:bg-[#4f46e5] disabled:opacity-50"
          >
            <Save className="h-4 w-4" />
            {tr(create.isPending ? 'Creating…' : 'Create campaign')}
          </button>
        </div>
      </CRMFormSection>
    </CRMModuleShell>
  );
}
