'use client';

import { FinanceAccess, FinanceDenied } from '@/components/finance/finance-access';
import { accessDenied } from '@/lib/access-denied';

import { Decimal } from 'decimal.js';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { collectPages } from '@/lib/collect-pages';
import { renewalAgenda, RenewalReview } from '@/components/finance/renewal-review';
import { Suspense, useEffect, useMemo, useState, type JSX } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { RecordPicker } from '@/components/crm/record-picker';
import { lookup } from '@/lib/lookup';
import { useCustomerLabels } from '@/hooks/use-customer-labels';
import { CustomerLabel } from '@/components/finance/customer-label';
import { useUsers, type UserRef } from '@/hooks/use-users';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { CircleDollarSign, Clock3, FileSignature } from 'lucide-react';
import {
  CRMCard,
  CRMEmptyState,
  CRMFilterPills,
  CRMMetricCard,
  CRMMetricGrid,
  CRMModuleShell,
  CRMPageHeader,
  CRMStatusBadge,
  CRMTableShell,
  CRMToolbar,
} from '@/components/ui/crm';
import { useUiStore } from '@/stores/ui.store';
import { useAuthStore } from '@/stores/auth.store';
import { formatCurrency, formatDate } from '@/lib/format';
import SendForSignature from '@/components/esign/SendForSignature';
import { ContractSettlementDialog, type RenewalContract } from '@/components/finance/ContractSettlementDialog';
import { ContractReview } from './contract-review';
import { ExportButton } from '@/components/export/ExportButton';

const contractCurrencies = ['USD','EUR','GBP','EGP','AED','SAR','QAR','KWD'];
export interface Contract extends RenewalContract {
  terms?: string | null;
  contractNumber: string;
  renewalTermDays: number;
  lineItems?: { description?: string; quantity?: number; unitPrice?: string | number;
    productId?: string; discountPercent?: number; taxPercent?: number }[];
  customFields?: {importantClauses?: string; preparedBy?: string};
  ownerId: string;
  version: number;
  status: 'DRAFT' | 'PENDING_SIGNATURE' | 'ACTIVE' | 'EXPIRED' | 'TERMINATED' | 'RENEWED';
  totalValue: string;
  currency: string;
  createdAt: string;
}

const statusTones: Record<Contract['status'], 'slate' | 'blue' | 'emerald' | 'rose' | 'orange'> = {
  DRAFT: 'slate',
  PENDING_SIGNATURE: 'blue',
  ACTIVE: 'emerald',
  EXPIRED: 'slate',
  TERMINATED: 'rose',
  RENEWED: 'orange',
};

type Paginated<T> = import('@nexus/shared-types').PaginatedResult<T>;

function ownerName(user: UserRef) {
  return `${user.firstName} ${user.lastName}`.trim() || user.email;
}

// Resolve just the names missing from the picker pages, with bounded concurrency.
function useContractNames(contracts: Contract[]) {
  const userId = useAuthStore((s) => s.userId);
  const tenantId = useAuthStore((s) => s.tenantId);
  const displayName = useAuthStore((s) => s.displayName);
  const accounts = useCustomerLabels('accounts', contracts.map(row => row.accountId));
  const owners = useUsers();
  const ownerNames = new Map((owners.data?.data ?? []).map((u) => [u.id, ownerName(u)]));
  if (userId && displayName) ownerNames.set(userId, displayName);

  const ownerIds = [...new Set(contracts.map((c) => c.ownerId).filter((id) => id && !ownerNames.has(id)))].sort();
  const extraOwners = useQuery({
    queryKey: ['users', 'list', 'contract-names', tenantId, userId, ownerIds],
    enabled: owners.isSuccess && ownerIds.length > 0,
    staleTime: 60_000,
    queryFn: ({ signal }) => lookup(ownerIds, async (id) => {
      const owner = await apiClients.auth.get<UserRef>(`/users/${encodeURIComponent(id)}`, { signal });
      return ownerName(owner);
    }, signal),
  });

  return {
    accounts,
    owner: (id: string) => ownerNames.get(id) ?? extraOwners.data?.[id] ??
      (owners.isLoading || extraOwners.isLoading ? '…' : 'Owner unavailable'),
  };
}

export default function ContractsPage(): JSX.Element {
  return <FinanceAccess permission="contracts:read" action="view contracts"><AuthorizedContractsPage /></FinanceAccess>;
}

function AuthorizedContractsPage(): JSX.Element {
  const actor = useAuthStore(s => JSON.stringify([s.tenantId, s.userId]));
  return <Suspense fallback={<Skeleton className="h-48" />}><ContractsRegister key={actor} /></Suspense>;
}

function ContractsRegister(): JSX.Element {
  const contractId = useSearchParams()?.get('contractId');
  const tenantId = useAuthStore(s => s.tenantId);
  const qc = useQueryClient();
  const toast = useUiStore((s) => s.pushToast);
  const userId = useAuthStore((s) => s.userId);
  const [status, setStatus] = useState<'ALL' | 'DUE' | Contract['status']>('ALL');
  const [form, setForm] = useState({
    name: '',
    accountId: '',
    ownerId: null as string | null,
    totalValue: '',
    currency: 'USD',
    startDate: '',
    endDate: '',
    renewalDays: '',
  });
  const validValue = (form.currency === 'KWD'
    ? /^\d{1,12}(?:\.\d{1,3})?$/
    : /^\d{1,13}(?:\.\d{1,2}0?)?$/).test(form.totalValue);
  const [terms,setTerms]=useState('');
  const [important,setImportant]=useState('');
  const [productId,setProductId]=useState('');
  const canSeeProducts=useAuthStore(s=>s.hasPermission('products:read'));
  const product=useQuery({
    queryKey:['contract-product',tenantId,userId,productId],
    enabled:Boolean(productId && canSeeProducts && tenantId && userId),
    queryFn:({signal})=>apiClients.finance.get<{id:string;name:string;currency:string;listPrice:string;isActive:boolean}>('/products/'+encodeURIComponent(productId),{signal}),
  });
  const linked=canSeeProducts && !product.isError && product.data?.isActive && product.data.id===productId ? product.data : null;
  const [mine, setMine] = useState(false);
  const canCreate = useAuthStore(s => s.hasPermission('contracts:create'));
  const canSign = useAuthStore(s => s.hasPermission('contracts:sign'));
  const canAssign = useAuthStore(s => s.hasPermission('contracts:update'));
  const [handoff, setHandoff] = useState<{ id: string; version: number; to: string } | null>(null);
  const transfer = useMutation({
    mutationFn: (change: { id: string; version: number; to: string }) =>
      apiClients.finance.patch('/contracts/' + encodeURIComponent(change.id), {
        ownerId: change.to, expectedVersion: change.version,
      }),
    onSuccess: async () => {
      setHandoff(null);
      await qc.invalidateQueries({ queryKey: ['contracts'] });
      toast({ variant: 'success', title: 'Contract and renewal owner updated' });
    },
    onError: () => { void qc.invalidateQueries({ queryKey: ['contracts'] }); },
  });
  const ownerId = form.ownerId ?? userId ?? '';
  const query = useQuery({
    queryKey: ['contracts', tenantId, userId, contractId, status],
    queryFn: async ({ signal }) => {
      if (contractId) {
        if (!/^[a-z0-9_-]{1,128}$/i.test(contractId)) throw new Error('Invalid contract');
        const contract = await apiClients.finance.get<Contract>('/contracts/' + contractId, { signal });
        return [contract];
      }
      const result = await collectPages<Contract>(page =>
        apiClients.finance.get<Paginated<Contract>>('/contracts', {
          params: { status: status === 'DUE' ? 'ACTIVE' : status !== 'ALL' ? status : undefined, page, limit: 100 }, signal,
        }), signal);
      return result.data;
    },
  });
  const termDays = form.renewalDays ? Number(form.renewalDays) : form.startDate && form.endDate
    ? Math.max(1, (Date.parse(form.endDate) - Date.parse(form.startDate)) / 86_400_000)
    : 365;
  const reversedDates = Boolean(form.startDate && form.endDate && form.startDate > form.endDate);
  const create = useMutation({
    mutationFn: () =>
      apiClients.finance.post('/contracts', {
        name: form.name,
        accountId: form.accountId,
        ownerId,
        totalValue: Number(form.totalValue),
        currency: form.currency || 'USD',
        startDate: form.startDate ? new Date(form.startDate).toISOString() : undefined,
        endDate: form.endDate ? new Date(form.endDate).toISOString() : undefined,
        autoRenew: false,
        renewalTermDays: termDays,
        terms: terms.trim() || undefined,
        customFields: important.trim() ? {importantClauses:important.trim()} : {},
        lineItems: linked ? [{productId:linked.id,description:linked.name,quantity:1,unitPrice:Number(form.totalValue)}] : [],
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['contracts'] });
      setForm({
        name: '',
        accountId: '',
        ownerId: null,
        totalValue: '',
        currency: 'USD',
        startDate: '',
        endDate: '',
        renewalDays: '',
      });
      setTerms(''); setImportant(''); setProductId('');
      toast({ variant: 'success', title: 'Contract created' });
    },
    onError: (err) => toast({ variant: 'error', title: 'Failed to create contract', description: err instanceof Error ? err.message : 'Unknown error' }),
  });
  const [review, setReview] = useState<Contract | null>(null);

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const agenda = useMemo(() => renewalAgenda((query.data ?? []).filter(row =>
    !mine || row.ownerId === userId), now), [query.data, now, mine, userId]);
  const contracts = status === 'DUE' ? agenda.due : agenda.ordered;
  const names = useContractNames(contracts);
  const activeContracts = contracts.filter((c) => c.status === 'ACTIVE');
  const values = new Map<string, Decimal>();
  for (const contract of activeContracts) {
    values.set(contract.currency, (values.get(contract.currency) ?? new Decimal(0)).plus(contract.totalValue));
  }
  const totalValue = Array.from(values, ([currency, amount]) =>
    formatCurrency(amount.toString(), currency)).join(' · ') || '—';
  const expiringSoon = agenda.expiring.length;

  if (accessDenied(query.error)) return <FinanceDenied action="view contracts" />;
  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={FileSignature}
        title="Contracts"
        description="Track lifecycle and signatures for customer contracts."
        actions={!query.isError && <ExportButton module="contracts" />}
        metrics={
          query.isError ? <p role="status">Totals unavailable</p> : <CRMMetricGrid>
            <CRMMetricCard icon={FileSignature} label="Active Contracts" value={activeContracts.length} tone="blue" />
            <CRMMetricCard icon={CircleDollarSign} label="Total Value" value={totalValue} tone="emerald" />
            <CRMMetricCard icon={Clock3} label="Expiring Soon" value={expiringSoon} tone="amber" />
            <CRMMetricCard icon={Clock3} label="Renewal action due" value={agenda.due.length} tone="amber" />
          </CRMMetricGrid>
        }
      />

      {canCreate && <CRMCard title="Create contract">
        <div className="grid items-end gap-3 md:grid-cols-3">
          <Input placeholder="Title" value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} />
          <RecordPicker field="accountId" value={form.accountId} onChange={(accountId) => setForm((p) => ({ ...p, accountId }))} />
          <RecordPicker field="ownerId" value={ownerId} onChange={(id) => setForm((p) => ({ ...p, ownerId: id }))} />
          <Input aria-label="Contract value" placeholder="Value" type="number" min="0" step={form.currency === 'KWD' ? '0.001' : '0.01'} value={form.totalValue} onChange={(e) => setForm((p) => ({ ...p, totalValue: e.target.value }))} />
          <label className="text-sm">Contract currency
            <select className="block h-10 w-full rounded border bg-surface p-2" value={form.currency}
              onChange={e=>setForm(p=>({...p,currency:e.target.value,totalValue:''}))}>
              {contractCurrencies.map(code=><option key={code}>{code}</option>)}
            </select>
          </label>
          {form.totalValue && !validValue && <p role="alert">Enter a nonnegative {form.currency} value with up to {form.currency === 'KWD' ? 3 : 2} decimal places.</p>}
          {form.currency === 'KWD' && <p>Use manual settlement for KWD. External billing and electronic clearance are unavailable.</p>}
          {canSeeProducts && <RecordPicker field="productId" label="Covered product or service" value={productId} onChange={id=>{setProductId(id);setForm(p=>({...p,totalValue:''}));}}/>}
          {productId && <div className="text-sm">
            {linked ? <>
              <p>{linked.name} · List price {linked.currency} {linked.listPrice}</p>
              {contractCurrencies.includes(linked.currency) && <button type="button" className="text-primary underline"
                onClick={()=>setForm(p=>({...p,currency:linked.currency,totalValue:String(linked.listPrice)}))}>Use catalog price</button>}
              {linked.currency!==form.currency && <p>Enter the agreed contract value in {form.currency}. No currency conversion is applied.</p>}
            </> : <p role="status">{product.isLoading ? 'Checking catalog…' : 'Select an active product or remove the link.'}</p>}
            <button type="button" className="ms-2 underline" onClick={()=>setProductId('')}>Remove link</button>
          </div>}
          <label>Contract terms<textarea maxLength={10000} rows={4} className="block w-full rounded border bg-surface p-2" value={terms} onChange={e=>setTerms(e.target.value)}/></label>
          <label>Important clauses and notice obligations<textarea maxLength={2000} rows={4} className="block w-full rounded border bg-surface p-2" value={important} onChange={e=>setImportant(e.target.value)}/></label>
          <Input type="date" value={form.startDate} onChange={(e) => setForm((p) => ({ ...p, startDate: e.target.value }))} />
           {reversedDates && <p role="alert" className="text-sm text-error">End date cannot be before start date.</p>}
          <Input type="date" min={form.startDate} value={form.endDate} onChange={(e) => setForm((p) => ({ ...p, endDate: e.target.value }))} />
        </div>
        <div className="mt-3">
          <label>Renewal term (days, default {termDays})
            <Input type="number" min={1} max={36500} value={form.renewalDays} placeholder={String(termDays)}
              onChange={e => setForm(p => ({ ...p, renewalDays: e.target.value }))} />
          </label>
          <Button onClick={() => create.mutate()} disabled={(!!productId && !linked) || !validValue || !Number.isInteger(termDays) || termDays < 1 || termDays > 36500 || reversedDates || create.isPending || !form.accountId || !ownerId || !form.name.trim()}>Create</Button>
        </div>
      </CRMCard>}

      <CRMToolbar>
        {contractId ? <Link className="text-primary underline" href="/contracts">View all contracts</Link> : <CRMFilterPills
          value={status}
          onChange={setStatus}
          options={['ALL', 'DUE', 'DRAFT', 'PENDING_SIGNATURE', 'ACTIVE', 'EXPIRED', 'TERMINATED', 'RENEWED'].map(
            (value) => ({ value: value as typeof status, label: value === 'DUE' ? 'Renewal action due' : value })
          )}
        />}
        {!contractId && <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={mine} onChange={e => setMine(e.target.checked)} />Assigned to me
        </label>}
      </CRMToolbar>

      <CRMTableShell>
        {query.isError ? (
          <button className="m-4 underline" onClick={() => void query.refetch()}>Could not load contracts. Retry</button>
        ) : query.isLoading ? (
          <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : contracts.length === 0 ? (
          <CRMEmptyState
            icon={FileSignature}
            title={status === 'DUE' ? 'No renewal actions due' : 'No contracts found'}
            description={
              status === 'ALL'
                ? 'Create a contract above to track its lifecycle and signatures.'
                : status === 'DUE' ? 'Active contracts will appear on their notice date.' : `No contracts with status ${status}. Try a different filter.`
            }
          />
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase text-on-surface-variant">
              <tr><th className="px-3 py-2">Title</th><th>Account</th><th>Owner</th><th>Status</th><th>Value</th><th>Start Date</th><th>End Date</th><th className="pe-3 text-end">Actions</th></tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {contracts.map((contract) => (
                <tr key={contract.id}>
                  <td className="px-3 py-2 font-medium">{contract.name}
                    {Array.isArray(contract.lineItems) && contract.lineItems.map((item,i)=>typeof item?.description==='string' &&
                      <p className="text-xs font-normal" key={i}>{item.description}</p>)}
                    {typeof contract.customFields?.importantClauses==='string' && contract.customFields.importantClauses &&
                      <details className="max-w-sm text-sm text-warning"><summary>Important clauses</summary>
                        <p className="whitespace-pre-wrap break-words">{contract.customFields.importantClauses}</p></details>}
                    {contract.terms && <details className="max-w-sm text-sm"><summary>Contract terms</summary>
                      <p className="whitespace-pre-wrap break-words font-normal">{contract.terms}</p></details>}
                  </td>
                  <td><CustomerLabel collection="accounts" labels={names.accounts} id={contract.accountId} /></td>
                  <td>{names.owner(contract.ownerId)}
                    {canAssign && contract.status === 'ACTIVE' && (handoff?.id === contract.id ?
                      <div className="my-2 min-w-52 space-y-2">
                        <p className="text-xs">Transfer this contract and its renewal to an active member with contract access.</p>
                        <RecordPicker field="ownerId" value={handoff.to} onChange={to => setHandoff({ ...handoff, to })} />
                        {transfer.isError && <p role="alert">Handoff failed. Check access and reopen the latest contract.</p>}
                        <Button disabled={!handoff.to || handoff.to === contract.ownerId || transfer.isPending}
                          onClick={() => transfer.mutate(handoff)}>Confirm transfer</Button>
                        <Button variant="secondary" disabled={transfer.isPending} onClick={() => setHandoff(null)}>Cancel</Button>
                      </div> :
                      <button className="block text-xs text-primary underline" disabled={transfer.isPending}
                        onClick={() => { transfer.reset(); setHandoff({ id: contract.id, version: contract.version, to: '' }); }}>
                        Transfer renewal
                      </button>)}
                  </td>
                  <td><CRMStatusBadge tone={statusTones[contract.status]}>{contract.status}</CRMStatusBadge></td>
                  <td>{formatCurrency(contract.totalValue, contract.currency)}</td>
                  <td>{contract.startDate ? formatDate(contract.startDate) : '—'}</td>
                  <td>{contract.endDate ? formatDate(contract.endDate) : '—'}
                    <RenewalReview contract={contract} now={now} />
                  </td>
                  <td className="space-y-2 pe-3 text-end">
                    {canSign && ['DRAFT', 'PENDING_SIGNATURE'].includes(contract.status) && (userId === contract.ownerId || userId === contract.customFields?.preparedBy
                      ? <p className="text-xs text-on-surface-variant">Another authorized signer must approve this contract.</p>
                      : <Button variant="secondary" onClick={() => setReview(contract)}>Review and sign</Button>)}
                    {canAssign && contract.status === 'ACTIVE' && <ContractSettlementDialog contract={contract} />}
                    {canSign && contract.status === 'DRAFT' && <SendForSignature contractId={contract.id} documentName={contract.name} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CRMTableShell>
      {review && canSign && userId && (
        <ContractReview contract={review} userId={userId}
          ownerName={names.owner} accountName={names.accounts.label}
          onClose={() => setReview(null)}
          onSigned={() => {
            setReview(null);
            void qc.invalidateQueries({ queryKey: ['contracts'] });
            toast({ variant: 'success', title: 'Contract signed' });
          }} />
      )}
    </CRMModuleShell>
  );
}
