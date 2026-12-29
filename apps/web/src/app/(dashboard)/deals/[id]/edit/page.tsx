'use client';

import { useContext } from 'react';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { memberLabel } from '@/lib/member-label';
import { DealDuplicateWarning } from '@/components/deals/deal-duplicate-warning';
import { useDealHandoff } from '@/components/deals/deal-handoff';
import {RecordFields} from '@/components/crm/record-fields';
import {currencies} from '@/lib/profile-options';

import type { Deal } from '@nexus/shared-types';
import { StageRequirements, type EvidenceDraft } from '@/components/deals/stage-requirements';
import { useLossReason } from '@/components/deals/loss-reason';

import { useParams, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useDeal, useUpdateDeal, transitionMessage } from '@/hooks/use-deals';
import { usePipelines, useStages } from '@/hooks/use-pipelines';
import { useUsers } from '@/hooks/use-users';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useAuthStore } from '@/stores/auth.store';


export default function DealEditPage() {
  const arabic = useContext(NavigationLocale) === 'ar';
  const params = useParams();
  const router = useRouter();
  const dealId = params.id as string;
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const canUpdate = hasPermission('deals:update');
  const dealQuery = useDeal(dealId);
  const pipelinesQuery = usePipelines();
  const usersQuery = useUsers({ forDeal: true, limit: 200 });
  const updateDeal = useUpdateDeal();

  const [custom,setCustom]=useState<Record<string,unknown>>({});
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [expectedCloseDate, setExpectedCloseDate] = useState('');
  const lossPrompt = useLossReason();
  const handoff = useDealHandoff();
  const [status, setStatus] = useState('OPEN');
  const [stageId, setStageId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [pipelineId, setPipelineId] = useState('');
  const [forecastCategory, setForecastCategory] = useState('PIPELINE');

  // Keep the original concurrency token and draft across background refreshes.
  const [snapshot, setSnapshot] = useState<Deal>();
  const [evidence, setEvidence] = useState<EvidenceDraft>({});
  const deal = snapshot?.id === dealId ? snapshot : undefined;
  const pipelines = pipelinesQuery.data ?? [];
  const selectedPipeline = pipelines.find((p) => p.id === pipelineId);
  const stagesQuery = useStages(selectedPipeline?.id ?? null);
  const stages = stagesQuery.data ?? [];
  const destination = stages.find(s => s.id === stageId);
  const owners = usersQuery.data?.data ?? [];

  useEffect(() => {
    const incoming = dealQuery.data;
    if (incoming?.id === dealId && !deal) {
      const deal = incoming;
      setSnapshot(deal);
      setEvidence({});
      setName(deal.name);
      setCustom(deal.customFields??{});
      setAmount(String(deal.amount ?? ''));
      setCurrency(deal.currency ?? 'USD');
      setExpectedCloseDate(deal.expectedCloseDate ? deal.expectedCloseDate.slice(0, 10) : '');
      setStatus(deal.status);
      setStageId(new URLSearchParams(window.location.search).get('stageId') || deal.stageId);
      setOwnerId(deal.ownerId);
      setPipelineId(deal.pipelineId);
      setForecastCategory(deal.forecastCategory);
    }
  }, [deal, dealId, dealQuery.data]);

  if (!canUpdate) {
    return (
      <div className="mx-auto max-w-4xl">
        <div className="rounded-lg border border-warning/30 bg-warning-container p-6 text-sm text-on-warning-container">
          {arabic ? 'ليس لديك صلاحية تعديل الصفقات.' : 'You do not have permission to edit deals.'}
        </div>
      </div>
    );
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!deal || !destination) return;
    const target = stages.find(s => s.id === stageId);
    const save = (loss?: { reason: string; detail?: string }) => updateDeal.mutate(
      {
        id: dealId,
        data: {
          ...evidence,
          customFields:{...custom,...evidence.customFields},
          name: name.trim(),
          amount: deal.amount != null && amount && Number(amount) !== Number(deal.amount) ? Number(amount) : undefined,
          currency: currency.trim() || undefined,
          version: deal.version,
          expectedCloseDate: expectedCloseDate === (deal.expectedCloseDate?.slice(0, 10) ?? '')
            ? undefined
            : expectedCloseDate ? new Date(expectedCloseDate).toISOString() : null,
          status: stageId !== deal.stageId || status === deal.status ? undefined : status as 'OPEN' | 'DORMANT',
          lostReason: loss?.reason,
          closeReason: loss?.detail?.slice(0, 500),
          stageId: stageId || undefined,
          ownerId: ownerId || undefined,
          pipelineId: pipelineId || undefined,
          forecastCategory: target?.isWon || target?.isLost || forecastCategory === deal.forecastCategory
            ? undefined
            : forecastCategory as 'PIPELINE' | 'BEST_CASE' | 'COMMIT' | 'CLOSED' | 'OMITTED',
        },
      },
      {
        onSuccess: () => {
          router.replace(ownerId && ownerId !== deal.ownerId ? '/deals' : `/deals/${dealId}`);
        },
      }
    );
    const proceed = () => {
      if (target && target.id !== deal.stageId) lossPrompt.request(target, 1, save, deal.status);
      else save();
    };
    if (ownerId && ownerId !== deal.ownerId) {
      const owner = owners.find(user => user.id === ownerId);
      handoff.review({
        dealName: name, accountId: deal.accountId, ownerId,
        ownerName: [owner?.firstName, owner?.lastName].filter(Boolean).join(' ') || owner?.email || 'New owner',
        onConfirm: proceed,
      });
    } else proceed();
  }

  if (dealQuery.isLoading || (!deal && !dealQuery.isError)) {
    return (
      <div className="mx-auto max-w-4xl">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="mt-4 h-96" />
      </div>
    );
  }

  if (!deal) {
    return (
      <div className="mx-auto max-w-4xl">
        <div className="rounded-lg border border-error/30 bg-error-container p-6 text-sm text-error">
          {arabic ? 'تعذّر تحميل الصفقة.' : 'Failed to load deal.'}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-on-surface">{arabic ? 'تعديل الصفقة' : 'Edit Deal'}</h1>
        <Button variant="secondary" onClick={() => router.push(`/deals/${dealId}`)}>
          {arabic ? 'إلغاء' : 'Cancel'}
        </Button>
      </div>

      {lossPrompt.dialog}
      {handoff.dialog}
      <form onSubmit={onSubmit} className="surface-card space-y-4 p-4 sm:p-5">
        <div>
          <label htmlFor="evidence-name" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'الاسم' : 'Name'}</label>
          <Input id="evidence-name" value={name} onChange={(e) => setName(e.target.value)} required className="mt-1" />
          <DealDuplicateWarning id={dealId} name={name} accountId={deal.accountId ?? undefined}
            amount={amount || null} currency={currency} stageId={stageId} />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="evidence-amount" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'المبلغ' : 'Amount'}</label>
            <Input type="number" step="any" disabled={deal.amount == null} id="evidence-amount" value={amount} onChange={(e) => setAmount(e.target.value)} className="mt-1" />
          </div>
          <div>
            <label htmlFor="evidence-currency" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'العملة' : 'Currency'}</label>
            <select id="evidence-currency" value={currency} onChange={e=>setCurrency(e.target.value)} className="block w-full rounded border bg-surface p-2">{currencies.map(c=><option key={c.value} value={c.value}>{c.value}</option>)}</select>
            {currency!==deal.currency&&<label key={currency}><input type="checkbox" required/> {arabic ? 'أكّد العملة الجديدة. لن تُحوّل المبالغ.' : 'Confirm new currency. Amounts are not converted.'}</label>}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-on-surface-variant">{arabic ? 'الاحتمال (%)' : 'Probability (%)'}</label>
            <Input readOnly aria-label={arabic ? 'احتمال المرحلة' : 'Stage probability'} value={stages.find(s => s.id === stageId)?.probability ?? deal.probability ?? ''} className="mt-1" />
            <p className="mt-1 text-xs text-on-surface-variant">{arabic ? 'تحدده المرحلة المختارة.' : 'Set by the selected stage.'}</p>
          </div>
          <div>
            <label htmlFor="evidence-expectedCloseDate" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'تاريخ الإغلاق المتوقع' : 'Expected Close Date'}</label>
            <Input aria-label={arabic ? 'تاريخ الإغلاق المتوقع' : 'Expected close date'} type="date" id="evidence-expectedCloseDate" value={expectedCloseDate} onChange={(e) => setExpectedCloseDate(e.target.value)} className="mt-1" />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="evidence-status" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'الحالة' : 'Status'}</label>
            <select
              disabled={deal.status === 'WON' || deal.status === 'LOST' || deal.stageId !== stageId}
              id="evidence-status" value={status}
              onChange={(e) => setStatus(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm"
            >
              <option value="OPEN">{arabic ? 'مفتوحة' : 'Open'}</option>
              <option disabled value="WON">{arabic ? 'ناجحة' : 'Won'}</option>
              <option disabled value="LOST">{arabic ? 'خاسرة' : 'Lost'}</option>
              <option value="DORMANT">{arabic ? 'غير نشطة' : 'Dormant'}</option>
            </select>
          </div>
          <div>
            <label htmlFor="evidence-forecastCategory" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'فئة التوقعات' : 'Forecast Category'}</label>
            <select
              aria-label={arabic ? 'فئة التوقعات' : 'Forecast category'}
              disabled={deal.status === 'WON' || deal.status === 'LOST' || stages.some(s => s.id === stageId && (s.isWon || s.isLost))}
              id="evidence-forecastCategory" value={forecastCategory}
              onChange={(e) => setForecastCategory(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm"
            >
              <option value="PIPELINE">{arabic ? 'مسار المبيعات' : 'Pipeline'}</option>
              <option value="BEST_CASE">{arabic ? 'أفضل احتمال' : 'Best Case'}</option>
              <option value="COMMIT">{arabic ? 'التزام' : 'Commit'}</option>
              {forecastCategory === 'CLOSED' && <option disabled value="CLOSED">{arabic ? 'مغلقة' : 'Closed'}</option>}
              <option value="OMITTED">{arabic ? 'مستبعدة' : 'Omitted'}</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div>
            <label htmlFor="evidence-pipelineId" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'مسار المبيعات' : 'Pipeline'}</label>
            <select
              id="evidence-pipelineId" value={pipelineId}
              onChange={(e) => {
                const nextPipelineId = e.target.value;
                setPipelineId(nextPipelineId);
                // The current stage belongs to the old pipeline; clear it so a
                // stale stageId can't be submitted against the new pipeline.
                setStageId('');
              }}
              className="mt-1 h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm"
            >
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="evidence-stageId" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'المرحلة' : 'Stage'}</label>
            <select
              id="evidence-stageId" aria-label={arabic ? 'المرحلة' : 'Stage'} required value={stageId}
              onChange={(e) => setStageId(e.target.value)}
              className="mt-1 h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm"
            >
              {!destination && <option value="">{arabic ? 'اختر مرحلة' : 'Choose a stage'}</option>}
              {stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label htmlFor="evidence-ownerId" className="block text-xs font-medium text-on-surface-variant">{arabic ? 'المسؤول' : 'Owner'}</label>
          <select
            id="evidence-ownerId" value={ownerId}
            onChange={(e) => setOwnerId(e.target.value)}
            className="mt-1 h-9 w-full rounded-md border border-outline-variant bg-surface px-2 text-sm"
          >
            {owners.map((u) => (
              <option key={u.id} value={u.id}>
                {memberLabel(u)}
              </option>
            ))}
          </select>
        </div>

        {pipelinesQuery.isError && <button type="button" onClick={() => void pipelinesQuery.refetch()}>{arabic ? 'تعذّر تحميل مسارات المبيعات. أعد المحاولة' : 'Unable to load pipelines. Retry'}</button>}
        {stagesQuery.isError && <button type="button" onClick={() => void stagesQuery.refetch()}>{arabic ? 'تعذّر تحميل متطلبات المرحلة. أعد المحاولة' : 'Unable to load stage requirements. Retry'}</button>}
        <RecordFields entity="deal" value={custom} onChange={setCustom}/>
        {destination && destination.id !== deal.stageId && <StageRequirements stage={destination}
          record={{ ...deal, name, amount, currency, expectedCloseDate, ownerId, pipelineId, stageId }}
          draft={evidence} change={setEvidence} />}
        {updateDeal.error && <p role="alert" className="text-sm text-error">{transitionMessage(updateDeal.error)}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="submit"
            isLoading={updateDeal.isPending}
            disabled={updateDeal.isPending || !destination}
          >
            {arabic ? 'حفظ التغييرات' : 'Save Changes'}
          </Button>
        </div>
      </form>
    </div>
  );
}
