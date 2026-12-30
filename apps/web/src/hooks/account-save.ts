import type { Account } from '@nexus/shared-types';
import type { UpdateAccountInput } from '@nexus/validation';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

// The record PATCH schema permits null for these optional values. Other
// fields retain the shared validation contract.
type Clearable = 'phone' | 'email' | 'legalName' | 'tradeName' | 'subIndustry' |
  'industry' | 'website' | 'annualRevenue' | 'employeeCount';
export type AccountChange = Omit<UpdateAccountInput, Clearable> & {
  [K in Clearable]?: UpdateAccountInput[K] | null;
};

export type AccountEdit = {
  id: string;
  tenantId: string;
  ifMatch: string;
  data: AccountChange;
  checkOnly?: boolean;
};

export class AccountWriteIssue extends Error {
  constructor(readonly reason: 'conflict' | 'unknown' | 'session') {
    super({
      conflict: 'This account changed. Compare your draft with the latest account before editing again.',
      unknown: 'We could not confirm this edit. Check the account and pending approvals before submitting again.',
      session: 'Your workspace or session changed. Reopen the account before editing.',
    }[reason]);
  }
}

function matches(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((value, i) => matches(actual[i], value));
  }
  if (!actual || !expected || typeof actual !== 'object' ||
      typeof expected !== 'object' || Array.isArray(actual)) return false;
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(actual, key) && matches((actual as Record<string, unknown>)[key], value));
}

function reflectsEdit(record: Account, data: AccountChange) {
  const fields = Object.entries(data).filter(([, value]) => value !== undefined);
  return fields.length > 0 && fields.every(([key, value]) => {
    if (!Object.hasOwn(record, key)) return false;
    const actual = record[key as keyof Account];
    // CRM serializes Decimal columns as strings. Avoid rounding comparison
    // through Number for identifiers and financial values.
    if ((key === 'creditLimit' || key === 'annualRevenue') &&
        typeof value === 'number' && typeof actual === 'string') return String(value) === actual;
    return matches(actual, value);
  });
}

export type AccountSaveResult = 'saved' | 'review' | 'confirmed';

export async function saveAccount(edit: AccountEdit): Promise<AccountSaveResult> {
  const { id, tenantId, data, ifMatch, checkOnly } = edit;
  const { userId } = useAuthStore.getState();
  if (!userId || !tenantId) throw new AccountWriteIssue('session');
  const checkScope = () => {
    const current = useAuthStore.getState();
    if (current.userId !== userId || current.tenantId !== tenantId) {
      throw new AccountWriteIssue('session');
    }
  };
  checkScope();
  const prior = Date.parse(ifMatch);
  if (!Number.isFinite(prior)) throw new AccountWriteIssue('conflict');

  if (!checkOnly) {
    try {
      const result = await apiClients.accounts.update(id, data, ifMatch, { userId, tenantId });
      checkScope();
      if (result === 'review') return 'review';
      if (result?.id === id && result.tenantId === tenantId && Date.parse(result.updatedAt) > prior &&
          reflectsEdit(result, data)) {
        return 'saved';
      }
    } catch (error) {
      if (error instanceof AccountWriteIssue) throw error;
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status === 412) throw new AccountWriteIssue('conflict');
      if (status && status < 500 && status !== 408) throw error;
    }
  }

  // Never replay an uncertain PATCH. A fresh authorized read can confirm the
  // values are present, but cannot attribute the write to this particular user.
  checkScope();
  const current = await apiClients.accounts.get<Account>(`/accounts/${encodeURIComponent(id)}`, {
    headers: { 'Cache-Control': 'no-cache' }, timeout: 8000,
  }).catch(() => undefined);
  checkScope();
  if (!current || current.id !== id || current.tenantId !== tenantId ||
      !(Date.parse(current.updatedAt) > prior)) throw new AccountWriteIssue('unknown');
  if (!reflectsEdit(current, data)) throw new AccountWriteIssue('conflict');
  return 'confirmed';
}
