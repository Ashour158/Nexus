'use client';

import { useExpiryDraft } from '@/hooks/use-expiry-draft';
import { useUnsavedForm } from '@/hooks/use-unsaved-form';
import { memberLabel } from '@/lib/member-label';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm, type Resolver, type SubmitHandler } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { Deal } from '@nexus/shared-types';
import {
  CreateDealSchema,
  UpdateDealSchema,
  type CreateDealInput,
  type UpdateDealInput,
} from '@nexus/validation';
import { useCreateDeal, useUpdateDeal } from '@/hooks/use-deals';
import { useAccounts } from '@/hooks/use-accounts';
import { useContacts } from '@/hooks/use-contacts';
import { usePipelineStore } from '@/stores/pipeline.store';
import { usePipelines, useStages } from '@/hooks/use-pipelines';
import { useUsers } from '@/hooks/use-users';
import { DealDuplicateWarning } from './deal-duplicate-warning';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';
import { Combobox, type ComboboxOption } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { MultiSelect, type MultiSelectOption } from '@/components/ui/multi-select';
import { Select } from '@/components/ui/select';
import { TagInput } from '@/components/ui/tag-input';
import { currencies } from '@/lib/profile-options';
import { useProfile } from '@/hooks/use-profile';
import { currencyDigits } from '@/lib/currency';
import { RecordFields } from '@/components/crm/record-fields';
import { useDealTerms } from '@/hooks/use-terms';
import { QuickCreateContact } from '@/components/deals/QuickCreateContact';
import { UserPlus } from 'lucide-react';
import { notify } from '@/lib/toast';

// ─── Types ──────────────────────────────────────────────────────────────────

/** What the form emits on submit. Matches `CreateDealInput` 1:1. */
export type DealFormValues = CreateDealInput;

export interface DealFormProps {
  mode: 'create' | 'edit';
  /** Deal id — required in edit mode for the update mutation. */
  dealId?: string;
  /**
   * Pre-filled values for edit mode (or partial prefill for create). The
   * parent page is responsible for extracting `contactIds` from the deal's
   * `DealContact` relations before passing them in.
   */
  initialValues?: Partial<DealFormValues>;
  onSuccess?: (deal: Deal) => void;
  onCancel?: () => void;
  /** Optional display title; defaults based on `mode`. */
  title?: string;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const SUPPORTED_CURRENCIES = currencies.map((c) => c.value);

// ─── Helpers ────────────────────────────────────────────────────────────────

function pickResolver(mode: 'create' | 'edit'): Resolver<DealFormValues> {
  const schema = mode === 'create' ? CreateDealSchema : UpdateDealSchema;
  return zodResolver(schema) as unknown as Resolver<DealFormValues>;
}

function isoDateToInputValue(iso: string | undefined | null): string {
  if (!iso) return '';
  const asDate = new Date(iso);
  if (Number.isNaN(asDate.getTime())) return '';
  return asDate.toISOString().slice(0, 10);
}

function inputValueToIsoDate(value: string): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

function buildDefaultValues(seed: Partial<DealFormValues> | undefined): DealFormValues {
  return {
    name: seed?.name ?? '',
    accountId: seed?.accountId ?? '',
    pipelineId: seed?.pipelineId ?? '',
    stageId: seed?.stageId ?? '',
    ownerId: seed?.ownerId ?? '',
    amount: seed?.amount ?? 0,
    currency: seed?.currency ?? 'USD',
    expectedCloseDate: seed?.expectedCloseDate,
    source: seed?.source,
    campaignId: seed?.campaignId,
    contactIds: seed?.contactIds ?? [],
    customFields: seed?.customFields ?? {},
    tags: seed?.tags ?? [],
  };
}

// ─── Component ──────────────────────────────────────────────────────────────

/**
 * Deal creation / edit form (Section 33 input schemas, Section 53 UI layer).
 *
 * Uses `react-hook-form` + `@hookform/resolvers/zod` with either
 * {@link CreateDealSchema} (create) or {@link UpdateDealSchema} (edit). All
 * reference data (accounts, pipelines, stages, users, contacts) is loaded
 * via dedicated TanStack Query hooks. When `pipelineId` changes, `stageId`
 * is cleared and the stage query automatically refetches the new pipeline's
 * stages.
 */
export function DealForm({
  mode,
  dealId,
  initialValues,
  onSuccess,
  onCancel,
  title,
}: DealFormProps): JSX.Element {
  const createMutation = useCreateDeal();
  const updateMutation = useUpdateDeal();
  const mutationPending =
    (mode === 'create' && createMutation.isPending) || (mode === 'edit' && updateMutation.isPending);

  // ── Permission gate ──────────────────────────────────────────────────────
  const requiredPermission = mode === 'create' ? 'deals:create' : 'deals:update';
  const accessToken = useAuthStore(s => s.accessToken);
  const [restricted, setRestricted] = useState<string[] | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    setRestricted(null);
    fetch('/bff/crm/field-permissions/mine', {headers: accessToken ? {Authorization: 'Bearer ' + accessToken} : {},
      cache:'no-store', signal:abort.signal}).then(async response => {
      if (!response.ok) return;
      const result = await response.json();
      if (!abort.signal.aborted && Array.isArray(result?.data?.blocked)) setRestricted(result.data.blocked);
    }).catch(() => {});
    return () => abort.abort();
  },[accessToken]);
  const canSetAmount = restricted !== null && !restricted.includes('amount');
  const currentUser = useAuthStore((s) => s.userId);
  const canSubmit = useAuthStore((s) => s.hasPermission(requiredPermission));

  // ── Reference-data queries ──────────────────────────────────────────────
  const [accountSearch, setAccountSearch] = useState('');
  const [contactSearch, setContactSearch] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [showQuickCreate, setShowQuickCreate] = useState(false);

  const pipelinesQuery = usePipelines();
  const accountsQuery = useAccounts({ search: accountSearch, limit: 50 });
  const contactsQuery = useContacts({ search: contactSearch, limit: 100 });
  const usersQuery = useUsers({ forDeal:true, search: userSearch, limit: 100 });

  // ── Form instance ───────────────────────────────────────────────────────
  const resolver = useMemo(() => pickResolver(mode), [mode]);

  const {
    control,
    register,
    handleSubmit,
    getValues,
    watch,
    setValue,
    setError,
    setFocus,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<DealFormValues>({
    resolver,
    defaultValues: buildDefaultValues({ ownerId: currentUser ?? undefined, ...initialValues }),
    mode: 'onBlur',
  });

  // Keep form in sync if `initialValues` changes after mount (e.g. async load).
  useEffect(() => {
    if (initialValues) {
      reset(buildDefaultValues(initialValues));
    }
  }, [initialValues, reset]);

  const pipelineId = watch('pipelineId');
  const restoredPipeline = useRef<string | undefined>(undefined);
  const draftGuard = useUnsavedForm();
  useExpiryDraft(() => getValues(), saved => {
    restoredPipeline.current = saved.pipelineId;
    reset(saved);
    draftGuard.changed();
  });
  const activePipeline = usePipelineStore(s => s.activePipelineId);
  useEffect(() => {
    if (mode === 'create' && !pipelineId && !restoredPipeline.current && activePipeline && pipelinesQuery.data?.some(p => p.id === activePipeline)) {
      setValue('pipelineId', activePipeline);
    }
  }, [activePipeline, mode, pipelineId, pipelinesQuery.data, setValue]);
  const stagesQuery = useStages(pipelineId || null);

  // ── Reset stageId when pipelineId changes ───────────────────────────────
  const previousPipelineIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (restoredPipeline.current && restoredPipeline.current === pipelineId) {
      previousPipelineIdRef.current = pipelineId;
      restoredPipeline.current = undefined;
      return;
    }
    if (previousPipelineIdRef.current !== pipelineId && previousPipelineIdRef.current !== undefined) {
      setValue('stageId', '', { shouldValidate: false, shouldDirty: true });
    }
    previousPipelineIdRef.current = pipelineId;
  }, [pipelineId, setValue]);

  // ── Derived option lists ────────────────────────────────────────────────
  const accountOptions: ComboboxOption[] = useMemo(
    () =>
      (accountsQuery.data?.data ?? []).map((a) => ({
        id: a.id,
        label: a.name,
        sublabel: a.industry ?? a.website ?? undefined,
      })),
    [accountsQuery.data],
  );

  const contactOptions: MultiSelectOption[] = useMemo(
    () =>
      (contactsQuery.data?.data ?? []).map((c) => ({
        id: c.id,
        label: `${c.firstName} ${c.lastName}`.trim() || c.email || c.id,
        sublabel: c.email ?? c.jobTitle ?? undefined,
      })),
    [contactsQuery.data],
  );

  const userOptions = useMemo(
    () =>
      (usersQuery.data?.data ?? []).map((u) => ({
        id: u.id,
        label: memberLabel(u),
        email: u.email,
      })),
    [usersQuery.data],
  );

  const stages = stagesQuery.data ?? [];
  const selectedStageId = watch('stageId');
  const pipelines = (pipelinesQuery.data ?? []).filter((p) => p.isActive !== false || p.id === pipelineId);
  const missingPipeline = pipelineId && pipelinesQuery.data && !pipelines.some(p => p.id === pipelineId);
  const missingStage = selectedStageId && stagesQuery.data && !stages.some(s => s.id === selectedStageId);
  const sole = pipelines.length === 1 ? pipelines[0] : undefined;
  const { singular } = useDealTerms();
  const accountId = watch('accountId');
  const currency = watch('currency');
  const pipelineCurrency = pipelines.find((p) => p.id === pipelineId)?.currency;
  const preferredCurrency = useProfile().data?.profile?.dashboardLayout?.currency;
  const accountCurrency = accountsQuery.data?.data?.find((a) => a.id === accountId)?.currency;
  const [chosen, setChosen] = useState<{ id: string; currency?: string | null }>();
  const appliedPreference = useRef(false);
  useEffect(() => {
    if (!appliedPreference.current && typeof preferredCurrency === 'string' && /^[A-Z]{3}$/.test(preferredCurrency)) {
      appliedPreference.current = true;
      if (!pipelineCurrency && !accountId && !initialValues?.currency && !watch('amount') && watch('currency') === 'USD') {
        setValue('currency', preferredCurrency);
      }
    }
  }, [preferredCurrency, pipelineCurrency, accountId, initialValues?.currency, setValue, watch]);
  const customerCurrency = accountCurrency ?? (chosen?.id === accountId ? chosen.currency : null);
  const mismatch = Boolean(
    (customerCurrency && customerCurrency !== currency) ||
      (pipelineCurrency && pipelineCurrency !== currency),
  );
  const fields = stagesQuery.data?.find((stage) => stage.id === selectedStageId)?.requiredFields;
  const needsDate = Array.isArray(fields) && fields.includes('expectedCloseDate');
  useEffect(() => {
    if (mode === 'create' && !pipelineId && !restoredPipeline.current && sole) {
      setValue('pipelineId', sole.id);
      if (sole.currency && !initialValues?.currency && !accountId && !watch('amount'))
        setValue('currency', sole.currency);
    }
  }, [mode, pipelineId, sole, initialValues?.currency, accountId, setValue, watch]);

  // ── Reference-data error surfacing ──────────────────────────────────────
  const referenceErrors: string[] = [];
  if (pipelinesQuery.isError) referenceErrors.push('pipelines');
  if (accountsQuery.isError) referenceErrors.push('accounts');
  if (usersQuery.isError) referenceErrors.push('users');
  if (contactsQuery.isError) referenceErrors.push('contacts');
  if (pipelineId && stagesQuery.isError) referenceErrors.push('stages');

  // ── Submit ──────────────────────────────────────────────────────────────
  const onSubmit: SubmitHandler<DealFormValues> = async (values) => {
    if (!restricted) {
      setError('root',{message:'Could not verify editable fields. Reload this page before saving.'});
      return;
    }
    values = Object.fromEntries(Object.entries(values).filter(([key]) => !restricted.includes(key))) as DealFormValues;
    // A saved draft can refer to a stage retired while the user was signed out.
    if (!pipelines.some(p => p.id === values.pipelineId)) {
      setError('pipelineId', { type: 'validate', message: 'Choose an available pipeline.' });
      setFocus('pipelineId');
      return;
    }
    if (!stages.some(s => s.id === values.stageId)) {
      setError('stageId', { type: 'validate', message: 'Choose an available stage.' });
      setFocus('stageId');
      return;
    }
    if (needsDate && !values.expectedCloseDate) {
      setError('expectedCloseDate', { message: 'Choose an expected close date for this stage.' });
      setFocus('expectedCloseDate');
      return;
    }

    try {
      if (mode === 'create') {
        const deal = await createMutation.mutateAsync(values);
        draftGuard.saved();
        notify.success('Deal saved');
        onSuccess?.(deal);
      } else {
        if (!dealId) {
          setError('root', {
            type: 'manual',
            message: 'Deal id is required for updates.',
          });
          return;
        }
        const payload: UpdateDealInput = values;
        const deal = await updateMutation.mutateAsync({
          id: dealId,
          data: payload,
        });
        draftGuard.saved();
        notify.success('Deal saved');
        onSuccess?.(deal);
      }
    } catch (err) {
      notify.error('Failed to save deal', err instanceof Error ? err.message : undefined);
      setError('root', {
        type: 'server',
        message: err instanceof Error ? err.message : 'Submission failed.',
      });
    }
  };

  const resolvedTitle = title ?? (mode === 'create' ? 'New Deal' : 'Edit Deal');
  const submitLabel =
    mode === 'create' ? (singular === 'deal' ? 'Create Deal' : 'Create ' + singular) : 'Save Changes';

  return (
    <form onChangeCapture={draftGuard.changed}
      onSubmit={handleSubmit(onSubmit)}
      data-testid="deal-form"
      className="surface-card flex flex-col gap-4 p-4 sm:p-5"
    >
      {resolvedTitle && (
        <header className="mb-1">
          <h2 className="text-lg font-semibold text-foreground">{resolvedTitle}</h2>
        </header>
      )}

      {/* Root-level server error */}
      {errors.root && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          {errors.root.message}
        </div>
      )}

      {/* Reference-data load errors — non-blocking but visible */}
      {referenceErrors.length > 0 && (
        <div
          role="alert"
          data-testid="deal-form-reference-error"
          className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-sm text-warning dark:text-warning"
        >
          Failed to load: {referenceErrors.join(', ')}. Some fields may be empty — please retry or refresh.
        </div>
      )}

      {/* Permission notice */}
      {!canSubmit && (
        <div
          role="alert"
          data-testid="deal-form-permission-denied"
          className="rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
        >
          You don&apos;t have permission to {mode === 'create' ? 'create' : 'edit'} deals. Contact an
          administrator if you believe this is a mistake.
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* Name */}
        <FormField label="Deal name" required error={errors.name ? 'Enter a deal name.' : undefined} className="md:col-span-2">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              invalid={Boolean(errors.name)}
              placeholder="Acme Corp — Enterprise Plan"
              {...register('name')}
            />
          )}
        </FormField>

        {(mode === 'create' || dealId) && <DealDuplicateWarning id={mode === 'edit' ? dealId : undefined} name={watch('name') ?? ''} accountId={accountId}
          amount={watch('amount')} currency={currency} stageId={selectedStageId} />}

        {/* Account combobox */}
        <FormField label="Account" required error={errors.accountId ? 'Choose an account.' : undefined}>
          {({ id, describedBy }) => (
            <Controller
              control={control}
              name="accountId"
              render={({ field }) => (
                <Combobox
                  id={id}
                  describedBy={describedBy}
                  value={field.value || null}
                  onChange={(v) => {
                    const selected = accountsQuery.data?.data?.find((a) => a.id === v);
                    setChosen(selected ? { id: selected.id, currency: selected.currency } : undefined);
                    if (mode === 'create' && selected?.currency && !watch('amount'))
                      setValue('currency', selected.currency);
                    field.onChange(v ?? '');
                  }}
                  options={accountOptions}
                  onSearchChange={setAccountSearch}
                  placeholder="Search accounts…"
                  invalid={Boolean(errors.accountId)}
                  isLoading={accountsQuery.isLoading}
                />
              )}
            />
          )}
        </FormField>

        {/* Owner */}
        <FormField label="Owner" required error={errors.ownerId ? 'Choose an owner.' : undefined}>
          {({ id, describedBy }) => (
            <Controller
              control={control}
              name="ownerId"
              render={({ field }) => (
                <Combobox
                  id={id}
                  describedBy={describedBy}
                  value={field.value || null}
                  onChange={(v) => field.onChange(v ?? '')}
                  options={userOptions.map((u) => ({
                    id: u.id,
                    label: u.label,
                    sublabel: u.email,
                  }))}
                  onSearchChange={setUserSearch}
                  placeholder="Search users…"
                  invalid={Boolean(errors.ownerId)}
                  isLoading={usersQuery.isLoading}
                />
              )}
            />
          )}
        </FormField>

        {/* Pipeline */}
        <FormField label="Pipeline" required error={missingPipeline ? 'The saved pipeline is no longer available. Choose another pipeline.' : errors.pipelineId ? 'Choose a pipeline.' : undefined}>
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              invalid={Boolean(errors.pipelineId || missingPipeline)}
              {...register('pipelineId')}
              value={pipelineId ?? ''}
            >
              <option value="">Select a pipeline…</option>
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        {/* Stage — filtered by pipeline */}
        <FormField label="Stage" required error={missingStage ? 'The saved stage is no longer available. Choose another stage.' : errors.stageId ? 'Choose a stage.' : undefined}>
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              invalid={Boolean(errors.stageId || missingStage)}
              disabled={!pipelineId || stagesQuery.isLoading}
              {...register('stageId')}
              value={selectedStageId ?? ''}
            >
              <option value="">
                {pipelineId
                  ? stagesQuery.isLoading
                    ? 'Loading stages…'
                    : 'Select a stage…'
                  : 'Select a pipeline first'}
              </option>
              {stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        {/* Amount */}
        {canSetAmount ? <FormField label="Amount" required error={errors.amount ? 'Enter a valid deal value.' : undefined}>
          {({ id, describedBy }) => (
            <div className="relative">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 start-0 flex items-center ps-3 text-xs text-muted-foreground"
              >
                {watch('currency') || 'USD'}
              </span>
              <Input
                id={id}
                type="number"
                min={0}
                step={10 ** -currencyDigits(currency)}
                inputMode="decimal"
                aria-describedby={describedBy}
                invalid={Boolean(errors.amount)}
                className="ps-12 tabular-nums"
                {...register('amount', { valueAsNumber: true })}
              />
            </div>
          )}
        </FormField> : <p className="text-sm text-on-surface-variant">{restricted ? 'Amount is managed by an authorized colleague.' : 'Checking amount permissions…'}</p>}

        {/* Currency */}
        <FormField label="Currency" required error={errors.currency?.message}>
          {({ id, describedBy }) => (
            <Select
              id={id}
              aria-describedby={describedBy}
              invalid={Boolean(errors.currency)}
              {...register('currency')}
            >
              {SUPPORTED_CURRENCIES.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          )}
        </FormField>

        {mismatch && (
          <label
            key={[accountId, pipelineId, customerCurrency, currency].join('/')}
            className="col-span-full rounded-md bg-warning-container p-3"
          >
            <input type="checkbox" required /> Use {currency} for this transaction (account{' '}
            {customerCurrency || 'unspecified'}, pipeline {pipelineCurrency || 'unspecified'}). The amount
            entered will not be converted.
          </label>
        )}
        {/* Probability */}
        <FormField label="Probability (%)" hint="Set by the selected stage.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              readOnly
              value={stages.find((stage) => stage.id === selectedStageId)?.probability ?? ''}
              aria-describedby={describedBy}
            />
          )}
        </FormField>

        {/* Expected close date */}
        <FormField label="Expected close date" required={needsDate} error={errors.expectedCloseDate?.message}>
          {({ id, describedBy }) => (
            <Controller
              control={control}
              name="expectedCloseDate"
              render={({ field }) => (
                <Input
                  id={id}
                  type="date"
                  required={needsDate}
                  ref={field.ref}
                  aria-describedby={describedBy}
                  invalid={Boolean(errors.expectedCloseDate)}
                  value={isoDateToInputValue(field.value ?? null)}
                  onChange={(e) => field.onChange(inputValueToIsoDate(e.target.value))}
                  onBlur={field.onBlur}
                />
              )}
            />
          )}
        </FormField>

        {/* Source */}
        <FormField label="Source" error={errors.source?.message}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              invalid={Boolean(errors.source)}
              placeholder="Inbound, Referral, …"
              {...register('source', {
                setValueAs: (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
              })}
            />
          )}
        </FormField>

        {/* Contacts — multi-select */}
        <FormField label="Contacts" error={errors.contactIds?.message} className="md:col-span-2">
          {({ id, describedBy }) => (
            <Controller
              control={control}
              name="contactIds"
              render={({ field }) => (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-on-surface-variant">Select one or more contacts</span>
                    <button
                      type="button"
                      onClick={() => setShowQuickCreate(true)}
                      className="flex items-center gap-1.5 text-sm font-medium text-primary hover:text-primary"
                    >
                      <UserPlus className="h-4 w-4" /> New contact
                    </button>
                  </div>
                  <MultiSelect
                    id={id}
                    describedBy={describedBy}
                    value={field.value ?? []}
                    onChange={(v) => field.onChange(v)}
                    options={contactOptions}
                    onSearchChange={setContactSearch}
                    isLoading={contactsQuery.isLoading}
                    placeholder="Select contacts…"
                    invalid={Boolean(errors.contactIds)}
                  />
                  {showQuickCreate ? (
                    <QuickCreateContact
                      onCreated={(contact) => {
                        field.onChange([...(field.value ?? []), contact.id]);
                        setShowQuickCreate(false);
                      }}
                      onCancel={() => setShowQuickCreate(false)}
                    />
                  ) : null}
                </div>
              )}
            />
          )}
        </FormField>

        {/* Tags */}
        <FormField
          label="Tags"
          error={errors.tags?.message}
          className="md:col-span-2"
          hint="Press Enter or comma to add a tag."
        >
          {({ id, describedBy }) => (
            <Controller
              control={control}
              name="tags"
              render={({ field }) => (
                <TagInput
                  id={id}
                  describedBy={describedBy}
                  value={field.value ?? []}
                  onChange={(v) => field.onChange(v)}
                  invalid={Boolean(errors.tags)}
                />
              )}
            />
          )}
        </FormField>

        <RecordFields
          entity="deal"
          value={watch('customFields') ?? {}}
          onChange={(v) => setValue('customFields', v, { shouldDirty: true })}
        />
      </div>

      <footer className="mt-2 flex items-center justify-end gap-2 border-t border-border pt-4">
        {onCancel && (
          <Button
            type="button"
            variant="secondary"
            onClick={onCancel}
            disabled={mutationPending || isSubmitting}
          >
            Cancel
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          isLoading={mutationPending || isSubmitting}
          disabled={!canSubmit || pipelinesQuery.isLoading || stagesQuery.isLoading}
          title={!canSubmit ? `Requires permission: ${requiredPermission}` : undefined}
        >
          {submitLabel}
        </Button>
      </footer>
    </form>
  );
}
