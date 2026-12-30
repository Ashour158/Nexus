import { callInternalService } from './internal-client.js';

type Mapping = Record<string, [string, string?]>;
export const recordSources = new Map<string, Mapping>([
  [
    'crm-service',
    {
      accounts: ['ACCOUNT', 'code'],
      contacts: ['CONTACT'],
      leads: ['LEAD'],
      deals: ['DEAL'],
      activities: ['ACTIVITY'],
      tasks: ['TASK'],
    },
  ],
  [
    'finance-service',
    {
      products: ['PRODUCT', 'sku'],
      rfqs: ['RFQ', 'rfqNumber'],
      quotes: ['QUOTE', 'quoteNumber'],
      orders: ['ORDER', 'orderNumber'],
      invoices: ['INVOICE', 'invoiceNumber'],
      contracts: ['CONTRACT', 'contractNumber'],
      // A customer's recurring agreement belongs to Finance. Never mix it with
      // the platform plan in billing-service, even when the two IDs coincide.
      subscriptions: ['FINANCE_SUBSCRIPTION'],
      'product-kits': ['PRODUCT_KIT', 'sku'],
      'discount-requests': ['DISCOUNT_REQUEST'],
      vendors: ['VENDOR', 'code'],
      payments: ['PAYMENT'],
      'invoice-credits': ['INVOICE_CREDIT', 'reference'],
      commissions: ['COMMISSION'],
    },
  ],
  ['billing-service', { subscriptions: ['SUBSCRIPTION'] }],
  ['ticket-service', { tickets: ['TICKET', 'number'] }],
  ['campaign-service', { campaigns: ['CAMPAIGN'], segments: ['SEGMENT'], 'marketing/journeys': ['JOURNEY'] }],
  ['workflow-service', {
    workflows: ['WORKFLOW'], journeys: ['WORKFLOW_JOURNEY'],
    'command-center/journeys': ['COMMAND_JOURNEY'], 'automation-rules': ['AUTOMATION_RULE'],
  }],
]);

export function createdReference(
  service: string,
  path: string,
  user: { tenantId?: string; sub?: string } | undefined,
  payload: unknown,
) {
  // Legacy companies share the CRM Account table. A cloned or renewed deal
  // has a new identity distinct from the deal in the action URL.
  if (service === 'crm-service') {
    if (/^\/api\/v1\/companies\/?$/.test(path)) path = '/api/v1/accounts';
    const deal = /^\/api\/v1\/deals\/([a-zA-Z0-9_-]+)\/(clone|convert-to-renewal)\/?$/.exec(path);
    if (deal) {
      if ((payload as { data?: { id?: unknown } } | null)?.data?.id === deal[1]) return;
      path = '/api/v1/deals';
    }
  }
  // Conversions return the new document rather than a normal collection POST.
  // Never file the source RFQ or transition ledger ID as the resulting quote.
  if (service === 'finance-service' && user?.tenantId && user.sub) {
    const rfq = /^\/api\/v1\/rfqs\/([a-zA-Z0-9_-]+)\/convert\/?$/.exec(path);
    if (rfq) {
      const response = payload as {success?:boolean;data?:Record<string,unknown>} | undefined;
      const data = response?.data;
      if (response?.success !== true || data?.rfqId !== rfq[1] ||
          typeof data?.quoteId !== 'string' || !data.quoteId ||
          (data.tenantId !== undefined && data.tenantId !== user.tenantId)) return;
      return {tenantId:user.tenantId,actorId:user.sub,entityType:'QUOTE',entityId:data.quoteId,
        sourceCode:typeof data.quoteNumber === 'string' ? data.quoteNumber : undefined};
    }
    if (/^\/api\/v1\/quotes\/[a-zA-Z0-9_-]+\/convert-order\/?$/.test(path)) path='/api/v1/orders';
  }
  if (service === 'finance-service' && /^\/api\/v1\/invoices\/[a-zA-Z0-9_-]+\/payments\/?$/.test(path)) {
    path = '/api/v1/payments';
  }
  const collection = service === 'billing-service' ? /^\/api\/v1\/billing\/([a-z]+)\/?$/ : /^\/api\/v1\/([a-z/-]*[a-z])\/?$/;
  const route = collection.exec(path)?.[1];
  const map = recordSources.get(service);
  if (!user?.tenantId || !user.sub || !route || !map || !Object.hasOwn(map, route)) return;
  const [kind, field] = map[route]!;
  const result = payload as { success?: boolean; data?: Record<string, unknown> } | undefined;
  const entityType = kind === 'ACTIVITY' && result?.data?.type === 'TASK' ? 'TASK' : kind;
  // CPQ returns { quote, pricing }. Pricing is never a source of record identity.
  const nested = entityType === 'QUOTE' ? result?.data?.quote : undefined;
  const row = nested === undefined ? result?.data : (nested as Record<string, unknown> | null);
  if (!result?.success || !row || typeof row.id !== 'string' || !row.id) return;
  if (row.tenantId !== undefined && row.tenantId !== user.tenantId) return;
  const source = field && row[field];
  return {
    tenantId: user.tenantId,
    actorId: user.sub,
    entityId: row.id,
    entityType,
    sourceCode: typeof source === 'string' && source.trim() ? source : undefined,
  };
}

// Lead conversion commits multiple linked records and returns HTTP 200.
// Register only verified identities from the result, including existing
// accounts missing from a historical import. No names or contact data leave CRM.
export function committedReferences(service: string, status: number, path: string,
  user: { tenantId?: string; sub?: string } | undefined, payload: unknown) {
  const conversion = service === 'crm-service' && /^\/api\/v1\/leads\/([a-zA-Z0-9_-]+)\/convert\/?$/.exec(path);
  if (conversion && (status === 200 || status === 201)) {
    const response = payload as { success?: boolean; data?: Record<string, unknown> } | null;
    const data = response?.data;
    if (!user?.tenantId || !user.sub || response?.success !== true || data?.leadId !== conversion[1] ||
        (data.tenantId !== undefined && data.tenantId !== user.tenantId)) return [];
    const entries = [];
    for (const key of ['lead', 'account', 'contact', 'deal']) {
      const row = data[key] as Record<string, unknown> | null;
      if (key === 'deal' && !row && !data.dealId) continue;
      if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(row.id) ||
          row.id !== data[key + 'Id'] || row.deletedAt || row.archiveHeldAt) return [];
      const entry = createdReference(service, '/api/v1/' + key + 's', user, { success: true, data: row });
      if (!entry) return [];
      entries.push(entry);
    }
    return entries;
  }
  if (status !== 201 && !(status === 200 && service === 'finance-service' &&
      /^\/api\/v1\/rfqs\/[^/]+\/convert\/?$/.test(path))) return [];
  const entry = createdReference(service, path, user, payload);
  return entry ? [entry] : [];
}

export async function registerReference(
  baseUrl: string,
  entry: NonNullable<ReturnType<typeof createdReference>>,
) {
  const { entityType, ...body } = entry;
  const send = () =>
    callInternalService({
      baseUrl,
      service: 'metadata-service',
      method: 'POST',
      tenantId: entry.tenantId,
      path: '/api/v1/internal/codes/' + entityType + '/register',
      body,
      timeoutMs: 1200,
    });
  // Registration is idempotent on (tenant, type, id), including after a lost response.
  const reply = await send().catch(send) as {success?:boolean;data?:{code?:string}};
  if (reply?.success !== true || !reply.data?.code) throw new Error('Missing filing confirmation');
}
