import { useInvoiceLocale } from '@/components/finance/invoice-locale';
import { collectPages } from '@/lib/collect-pages';
import { useAuthStore } from '@/stores/auth.store';
import { retryFinanceRead } from '@/lib/finance-read';
import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type {
  PaginatedResult,
} from '@nexus/shared-types';
import type {
  CreateInvoiceInput,
  UpdateInvoiceInput,
  RecordPaymentInput,
} from '@nexus/validation';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';

/**
 * React Query hooks for the Finance/Invoices domain.
 */

export interface InvoiceLineItem {
  productName?: string;
  listPrice?: number;
  discountAmount?: number;
  id?: string;
  productId?: string;
  description: string;
  quantity: number;
  unitPrice: number;
  discountPercent?: number;
  taxPercent?: number;
  total?: number;
}

export interface Invoice {
  serviceBillingHold?: 'REVIEW' | 'UNAVAILABLE';
  serviceAdvances?: Array<{
    id: string; reference: string; currency: string; amount: string; recordedBy: string;
    receivedAt: string; status: 'PENDING' | 'VERIFIED' | 'CANCELLED' | 'APPLIED' | 'REFUND_PENDING' | 'REFUNDED';
    refundRecordedBy?:string; refundReference?:string; refundReason?:string; refundAt?:string;
  }>;
  serviceContribution?: { currency: string; netRevenue: string; quotedCost: string; contribution: string } | null;
  enabledProviders?: string[];
  id: string;
  tenantId: string;
  invoiceNumber: string;
  accountId: string;
  accountName?: string | null;
  issuerName?: string | null;
  orderNumber?: string | null;
  subscriptionId?: string | null;
  contractId?: string | null;
  status: 'DRAFT' | 'SENT' | 'PARTIAL' | 'PAID' | 'OVERDUE' | 'VOID' | 'UNCOLLECTIBLE';
  currency: string;
  subtotal: string;
  discountAmount: string;
  taxAmount: string;
  total: string;
  creditedAmount?: string;
  externalInvoiceId?: string | null;
  paidAmount?: string | null;
  netPayableAmount?: string;
  withholdingAmount?: string;
  pendingChequeAmount?: string;
  outstandingAmount?: string;
  dueDate?: string | null;
  paidAt?: string | null;
  issuedAt?: string | null;
  sentAt?: string | null;
  deliveryConfigured?: boolean;
  customerDelivery?: {state:'SUBMITTING'|'QUEUED'|'DELIVERED'|'FAILED'|'UNKNOWN';updatedAt:string} | null;
  issueEvent?: 'QUEUED' | 'PUBLISHED' | 'FAILED' | 'UNKNOWN';
  clearedAt?: string | null;
  voidedAt?: string | null;
  overdueAt?: string | null;
  submissionState?: string | null;
  notes?: string | null;
  lineItems: InvoiceLineItem[];
  customFields?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  payments?: Payment[];
}

export interface Payment {
  replayed?: boolean;
  id: string;
  invoiceId: string;
  amount: string;
  currency: string;
  method: string;
  status: string;
  reference?: string | null;
  gateway?: string | null;
  gatewayRef?: string | null;
  paidAt?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface InvoiceListFilters {
  page?: number;
  limit?: number;
  accountId?: string;
  status?: Invoice['status'];
  fromDate?: string;
  toDate?: string;
  search?: string;
}

type InvoiceListResponse = PaginatedResult<Invoice>;

export const invoiceKeys = {
  all: ['invoices'] as const,
  lists: () => [...invoiceKeys.all, 'list'] as const,
  list: (f: Record<string, unknown>) => [...invoiceKeys.lists(), f] as const,
  details: () => [...invoiceKeys.all, 'detail'] as const,
  detail: (id: string) => [...invoiceKeys.details(), id] as const,
  payments: (id: string) => [...invoiceKeys.detail(id), 'payments'] as const,
};

export function useInvoices(filters: InvoiceListFilters = {}) {
  const normalized: Record<string, unknown> = {
    page: filters.page ?? 1,
    limit: filters.limit ?? 25,
    accountId: filters.accountId,
    status: filters.status,
    fromDate: filters.fromDate,
    toDate: filters.toDate,
    search: filters.search?.trim() || undefined,
  };
  return useQuery<InvoiceListResponse>({
    queryKey: invoiceKeys.list(normalized),
    queryFn: () => apiClients.finance.get<InvoiceListResponse>('/invoices', { params: normalized }),
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
}

// Reconcile pages before showing counts. A failed or drifting page invalidates
// the entire queue, so an incomplete book never appears to be settled.
export function useCollections() {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const allowed = useAuthStore(s => s.hasPermission('invoices:read'));
  return useQuery({
    queryKey: [...invoiceKeys.lists(), 'collections', tenant, actor],
    enabled: allowed && Boolean(tenant && actor),
    queryFn: ({ signal }) => collectPages<Invoice>(page =>
      apiClients.finance.get<InvoiceListResponse>('/invoices', {params:{page,limit:100},signal}), signal),
    retry: retryFinanceRead,
  });
}

export function useInvoice(id: string) {
  return useQuery<Invoice>({
    queryKey: invoiceKeys.detail(id),
    queryFn: () => apiClients.finance.get<Invoice>(`/invoices/${id}`),
    enabled: Boolean(id),
    retry: retryFinanceRead,
  });
}

export function useInvoicePayments(id: string) {
  return useQuery<Payment[]>({
    queryKey: invoiceKeys.payments(id),
    queryFn: () => apiClients.finance.get<Payment[]>(`/invoices/${id}/payments`),
    enabled: Boolean(id),
  });
}

export function useCreateInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, CreateInvoiceInput>({
    mutationFn: (data) => apiClients.finance.post<Invoice>('/invoices', data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: invoiceKeys.lists() });
      notify.success('Invoice created');
    },
    onError: (err) => {
      notify.error('Failed to create invoice', err.message);
    },
  });
}

export function useUpdateInvoice() {
  const qc = useQueryClient();
  return useMutation<Invoice, Error, { id: string; data: UpdateInvoiceInput }>({
    mutationFn: ({ id, data }) => apiClients.finance.patch<Invoice>(`/invoices/${id}`, data),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: invoiceKeys.detail(id) });
      qc.invalidateQueries({ queryKey: invoiceKeys.lists() });
      notify.success('Invoice updated');
    },
    onError: (err) => {
      notify.error('Failed to update invoice', err.message);
    },
  });
}

export function useVoidInvoice() {
  const { text } = useInvoiceLocale();
  const qc = useQueryClient();
  return useMutation<Invoice, Error, string>({
    mutationFn: (id) => apiClients.finance.post<Invoice>(`/invoices/${id}/void`),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: invoiceKeys.detail(id) });
      qc.invalidateQueries({ queryKey: invoiceKeys.lists() });
      notify.success(text('Invoice voided'));
    },
    onError: (err) => {
      notify.error(text('Failed to void invoice'), err.message);
    },
  });
}

export function useRecordPayment() {
  const { text } = useInvoiceLocale();
  const qc = useQueryClient();
  return useMutation<Payment, Error, { id: string; data: RecordPaymentInput }>({
    mutationFn: ({ id, data }) => apiClients.finance.post<Payment>(`/invoices/${id}/payments`, data),
    onSuccess: (_d, { id }) => {
      qc.invalidateQueries({ queryKey: invoiceKeys.detail(id) });
      qc.invalidateQueries({ queryKey: invoiceKeys.payments(id) });
      qc.invalidateQueries({ queryKey: invoiceKeys.lists() });
      notify.success(_d.replayed ? text('Payment already recorded. No new receipt added.') : text('Payment recorded'));
    },
    onError: () => {
      notify.error(text('Payment unconfirmed'), text('Check the receipt ledger before retrying with the same reference.'));
    },
  });
}

export function useDeleteInvoice() {
  const qc = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) => apiClients.finance.delete<void>(`/invoices/${id}`),
    onSuccess: (_d, id) => {
      qc.removeQueries({ queryKey: invoiceKeys.detail(id) });
      qc.invalidateQueries({ queryKey: invoiceKeys.lists() });
      notify.success('Invoice deleted');
    },
    onError: (err) => {
      notify.error('Failed to delete invoice', err.message);
    },
  });
}
