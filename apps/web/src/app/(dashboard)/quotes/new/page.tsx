'use client';

import { useAuthStore } from '@/stores/auth.store';
import { FinanceAccess } from '@/components/finance/finance-access';

import { accessDenied } from '@/lib/access-denied';
import { useEffect, useRef, useState, type JSX } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { SUPPORTED_CURRENCIES } from '@/lib/currency';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { apiClients } from '@/lib/api-client';
import { formatCurrency, parseDecimal } from '@/lib/format';
import { LiveMarginPreviewCard } from '@/components/finance/LiveMarginPreviewCard';
import { priceIn } from '../../products/currency-prices';
import { currencyDigits } from '@/lib/currency';
import { staleDealLines, dealLineExceptions, dealQuoteLines, pricingItems, quoteLineIssues, type QuoteDraftLine } from '@/components/finance/deal-quote-lines';
import { useDealProducts } from '@/hooks/use-deal-products';
import { KitPicker } from '../../products/kit-editor';
import { useProducts } from '@/hooks/use-products';
import { useCpqPrice, useCreateQuote, type DeskEstimateSource } from '@/hooks/use-quotes';
import { cn } from '@/lib/cn';
import type { CreateQuoteInput } from '@nexus/validation';

interface DealRef {
  priceBookId?: string;
  legalEntityId?: string;
  customFields?: { legalEntityId?: string; priceBookId?: string };
  id: string;
  name: string;
  accountId: string;
  ownerId: string;
  currency: string;
  amount: string;
}

interface DealListResponse {
  data: DealRef[];
}

const STEPS = [
  { id: 0, title: 'Customer', subtitle: 'Select the deal this quote belongs to.' },
  { id: 1, title: 'Products', subtitle: 'Add catalog lines and quantities.' },
  { id: 2, title: 'Pricing', subtitle: 'Run CPQ with payment terms and promos.' },
  { id: 3, title: 'Review', subtitle: 'Name the quote, set validity, and create.' },
] as const;

type DeskLookup = { source: DeskEstimateSource; number: string | number; linked: boolean; quoteId?: string };
function DeskEntry({ caseId, accountId, contactId }: { caseId: string; accountId: string; contactId?: string }) {
  const router = useRouter();
  const lookup = useQuery({
    queryKey: ['desk-estimate', accountId, caseId, contactId],
    queryFn: ({ signal }) => apiClients.finance.get<DeskLookup>(
      '/service-estimates/by-desk/' + encodeURIComponent(caseId),
      { params: { accountId, contactId }, signal }),
    retry: false, gcTime: 0,
  });
  const quoteId = lookup.data?.quoteId;
  useEffect(() => {
    if (lookup.isSuccess && quoteId) router.replace('/quotes/' + encodeURIComponent(quoteId));
  }, [router, lookup.isSuccess, quoteId]);
  if (lookup.isError) return <p role="alert">Could not verify this Desk case. Check your access or <button className="underline" onClick={() => void lookup.refetch()}>try again</button>.</p>;
  if (!lookup.data || lookup.data.linked) return <p role="status">Checking the Desk estimate…</p>;
  return <FinanceAccess permission="quotes:create" action="create a service estimate">
    <AuthorizedNewQuotePage desk={{ ...lookup.data, accountId }} />
  </FinanceAccess>;
}

export default function NewQuotePage(): JSX.Element {
  const query = useSearchParams();
  if (query.has('deskCaseId')) {
    const caseId = query.get('deskCaseId');
    const accountId = query.get('accountId');
    if (!caseId || !accountId || query.has('serviceTicketId')) return <p role="alert">Open this case from the customer account.</p>;
    return <FinanceAccess permission="quotes:read" action="view service estimates">
      <DeskEntry key={query.toString()} caseId={caseId} accountId={accountId} contactId={query.get('contactId') ?? undefined} />
    </FinanceAccess>;
  }
  return <FinanceAccess permission="quotes:create" action="create quotes"><AuthorizedNewQuotePage /></FinanceAccess>;
}

function AuthorizedNewQuotePage({ desk }: { desk?: DeskLookup & { accountId: string } }): JSX.Element {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const manageTemplates = useAuthStore(s => s.hasPermission('settings:update') && s.hasPermission('quotes:update'));
  const serviceTicketId = searchParams.get('serviceTicketId');
  const preDealId = searchParams.get('dealId') ?? '';

  const [step, setStep] = useState(0);
  const [dealSearch, setDealSearch] = useState('');
  const [selectedDealId, setSelectedDealId] = useState(preDealId);
  const [productSearch, setProductSearch] = useState('');
  const [lineItems, setLineItems] = useState<QuoteDraftLine[]>([]);
  const [paymentTerms, setPaymentTerms] = useState('NET_30');
  const [promoCodeInput, setPromoCodeInput] = useState('');
  const [appliedPromos, setAppliedPromos] = useState<string[]>([]);
  const [quoteName, setQuoteName] = useState('');
  const [expiryDate, setExpiryDate] = useState(() => {
    const dt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    return dt.toISOString().slice(0, 10);
  });
  const [quoteTerms, setQuoteTerms] = useState('');
  const [quoteNotes, setQuoteNotes] = useState('');
  const [discountReasonCode, setDiscountReasonCode] = useState('COMPETITIVE_MATCH');
  const [discountReasonNotes, setDiscountReasonNotes] = useState('');
  const [winningProbability, setWinningProbability] = useState('65');
  const [selectedCurrency, setSelectedCurrency] = useState('USD');
  const [selectedContactId, setSelectedContactId] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const lineErrors = quoteLineIssues(lineItems, selectedCurrency);
  const heading = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  useEffect(() => {
    if (previousStep.current !== step) heading.current?.focus();
    previousStep.current = step;
  }, [step]);
  const [uiArabic, setUiArabic] = useState(false);

  useEffect(() => {
    if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('ar')) {
      setUiArabic(true);
    }
  }, []);

  const dealsQuery = useQuery<DealListResponse>({
    queryKey: ['quote-builder-deals', tenant, actor, dealSearch, desk?.accountId],
    queryFn: () =>
      apiClients.crm.get<DealListResponse>('/deals', {
        params: { search: dealSearch || undefined, limit: 25, status: 'OPEN', ...(desk && { accountId: desk.accountId }) },
      }),
    staleTime: 30_000,
  });

  const productsQuery = useProducts({ search: productSearch, limit: 100, isActive: true });
  const templatesQuery = useQuery<Array<{ id: string; name: string; version?: number; isDefault?: boolean; isActive?: boolean; status?: string; contentType?: string; variables?: unknown }>>({
    queryKey: ['quote-templates-picker', tenant, actor],
    queryFn: () => apiClients.finance.get('/quote-templates', { params: { limit: 50 } }),
    staleTime: 60_000,
  });
  const activeTemplates = (templatesQuery.data ?? []).filter(t => t.isActive !== false && (!t.contentType || t.contentType === 'text/html') && (!t.status || t.status === 'ACTIVE'));
  const chosenTemplate = activeTemplates.find(t => t.id === selectedTemplateId);
  const missingTemplate = Boolean(selectedTemplateId && !chosenTemplate);
  function applyTemplate(id: string) {
    const variables = activeTemplates.find(t => t.id === id)?.variables;
    const read = (key: string) => {
      const entry = Array.isArray(variables) ? variables.find(v => (v?.key ?? v?.name) === key) : null;
      const value = entry?.value ?? entry?.default ?? entry?.defaultValue ??
        (variables && typeof variables === 'object' ? (variables as Record<string, unknown>)[key] : undefined);
      return typeof value === 'string' ? value : '';
    };
    if ((quoteTerms || quoteNotes || paymentTerms !== 'NET_30') &&
      !window.confirm('Replace the terms, payment terms and notes with this selection?')) return;
    setSelectedTemplateId(id);
    setQuoteTerms(read('terms'));
    setPaymentTerms(read('paymentTerms') || 'NET_30');
    setQuoteNotes(read('notes'));
  }
  const cpqPrice = useCpqPrice();
  const createQuote = useCreateQuote();
  const submitQuote = useMutation({
    mutationFn: async () => {
      if (!canNextFrom0 || omissionsPending || !pricingResult || (pricingResult.priceReview && acceptedPrice !== pricingResult.priceReview)) throw new Error('Recalculate pricing before creating this quote.');
      if (!selectedDeal || !selectedContactId) throw new Error('Choose a deal and buyer.');
      const payload: CreateQuoteInput = {
        dealId: selectedDeal.id,
        ownerId: selectedDeal.ownerId,
        accountId: selectedDeal.accountId,
        contactId: selectedContactId,
        ...pricingScope,
        templateId: selectedTemplateId || undefined,
        name: quoteName || `Quote for ${selectedDeal.name}`,
        customFields: {
          ...(pricingScope.legalEntityId && { legalEntityId: pricingScope.legalEntityId }),
          policyVersion: pricingResult.policy.policyVersion,
          ...(pricingResult.priceReview && { priceReview: pricingResult.priceReview }),
          ...(exceptions.length && { omittedDealLines: exceptions }),
        },
        currency: selectedCurrency,
        validUntil: expiryDate ? new Date(expiryDate).toISOString() : undefined,
        terms: quoteTerms.trim(),
        notes: quoteNotes,
        paymentTerms: paymentTerms || undefined,
        appliedPromos,
        discountRequest: pricingResult?.approvalRequired && pricingResult.discountTotal > 0
          ? {
              requestedDiscountPercent: pricingResult.totals.subtotal > 0 ?
                (pricingResult.totals.discountAmount / pricingResult.totals.subtotal) * 100 : 0,
              reasonCode: discountReasonCode as never,
              reasonNotes: discountReasonNotes || 'Discount approval requested by CPQ pricing policy.',
              winningProbabilityIfApproved: Number(winningProbability),
              businessImpact: discountReasonNotes || undefined,
              customFields: {},
            }
          : undefined,
        items: pricedItems,
      };
      if (desk) return createQuote.mutateAsync({ ...payload, deskSource: desk.source });
      return createQuote.mutateAsync(serviceTicketId ? { ...payload, serviceTicketId } : payload);
    },
    onSuccess: (created) => router.push('/quotes/' + created.id),
  });

  const results = (dealsQuery.data?.data ?? []).filter(d => !desk || d.accountId === desk.accountId);
  const listed = results.find(d => d.id === selectedDealId);
  const linked = useQuery({
    queryKey: ['quote-builder-deal', tenant, actor, selectedDealId],
    queryFn: () => apiClients.crm.get<DealRef>('/deals/' + encodeURIComponent(selectedDealId)),
    enabled: Boolean(selectedDealId && !listed),
    staleTime: 30_000,
  });
  const selectedDeal = listed ?? (desk && linked.data?.accountId !== desk.accountId ? undefined : linked.data);
  const options = !listed && selectedDeal ? [selectedDeal, ...results] : results;
  const seed = useRef<string | null>(null);
  const [omissionReview, setOmissionReview] = useState('');
  const [acceptedPrice, setAcceptedPrice] = useState('');
  const supported = ['USD', 'EUR', 'GBP', 'EGP', 'AED', 'SAR', 'QAR', 'KWD'].includes(selectedCurrency)
    || (currencyDigits(selectedCurrency) !== 2 && (process.env.NEXT_PUBLIC_NEXUS_FINANCE_LEDGER_CURRENCIES ?? '')
      .split(',').map(code => code.trim()).includes(selectedCurrency));
  const products = useDealProducts(selectedDealId);
  useEffect(() => {
    if (!products.data || !selectedDeal || selectedDeal.id !== selectedDealId) return;
    const key = JSON.stringify([selectedDealId, selectedCurrency]);
    if (seed.current === key) return;
    seed.current = key;
    const source = products.data.map(line => ({ ...line, currency: line.currency || selectedDeal.currency }));
    setLineItems(dealQuoteLines(source, selectedCurrency));
  }, [products.data, selectedDeal, selectedDealId, selectedCurrency]);
  const currency = selectedCurrency;
  const dealLines = (products.data ?? []).map(line => ({
    ...line, currency: line.currency || selectedDeal?.currency || '',
  }));
  const stale = staleDealLines(dealLines, currency, lineItems);
  const exceptions = dealLineExceptions(dealLines, currency, lineItems);
  const omissionKey = JSON.stringify([selectedDealId, currency, exceptions, dealLines]);
  const omissionsPending = stale.length > 0 || (exceptions.length > 0 && omissionReview !== omissionKey);

  const [buyerSearch, setBuyerSearch] = useState('');
  type Buyer = { id: string; accountId?: string; firstName?: string; lastName?: string; email?: string };
  const contactsForAccountQuery = useQuery<{ data: Buyer[] }>({
    queryKey: ['quote-builder-contacts', tenant, actor, selectedDeal?.accountId, buyerSearch, desk?.source.contactId],
    queryFn: async ({ signal }) => {
      if (desk?.source.contactId) {
        const buyer = await apiClients.crm.get<Buyer>('/contacts/' + encodeURIComponent(desk.source.contactId), { signal });
        if (buyer?.accountId !== desk.accountId || buyer.id !== desk.source.contactId) throw new Error('Buyer no longer linked.');
        return { data: [buyer] };
      }
      return apiClients.crm.get<{ data: Buyer[] }>('/contacts', { params: { accountId: selectedDeal?.accountId, search: buyerSearch.trim() || undefined, limit: 50 }, signal });
    },
    enabled: Boolean(selectedDeal?.accountId),
    staleTime: 30_000,
  });

  useEffect(() => {
    setSelectedContactId(desk?.source.contactId ?? '');
    setBuyerSearch('');
    if (selectedDeal?.currency) {
      setSelectedCurrency(selectedDeal.currency);
    }
  }, [selectedDeal?.currency, selectedDeal?.id, desk?.source.contactId]);

  const pricingScope = {
    priceBookId: selectedDeal?.priceBookId || selectedDeal?.customFields?.priceBookId || undefined,
    legalEntityId: selectedDeal?.legalEntityId || selectedDeal?.customFields?.legalEntityId || undefined,
  };
  const pricedItems = pricingItems(lineItems);
  const request = {
    tenantId: '', ...pricingScope, dealId: selectedDealId, accountId: selectedDeal?.accountId ?? '',
    currency: selectedCurrency, paymentTerms, appliedPromos, items: pricedItems,
  };
  const pricingResult = !Object.keys(lineErrors).length && JSON.stringify(cpqPrice.variables) === JSON.stringify(request)
    ? cpqPrice.data : undefined;


  function addProduct(product: {
    id: string;
    name: string;
    nameAr?: string | null;
    listPrice: string;
  }, quantity=1) {
    const displayName = uiArabic ? (product.nameAr?.trim() ? product.nameAr : product.name) : product.name;
    setLineItems((prev) => {
      const existing = prev.find((l) => !l.fromDeal && l.productId === product.id);
      if (existing) {
        return prev.map((l) =>
          l === existing ? { ...l, quantity: l.quantity + quantity, enteredQuantity: undefined } : l
        );
      }
      const list = parseDecimal(product.listPrice);
      return [
        ...prev,
        {
          productId: product.id,
          productName: displayName,
          quantity,
          listPrice: list,
          unitPrice: list,
          key: 'catalog:' + product.id,
        },
      ];
    });
  }

  async function calculatePrice() {
    if (!selectedDeal) return;
    if (Object.keys(lineErrors).length) throw new Error('Check line quantities and prices.');
    await cpqPrice.mutateAsync(request);
  }

  function next() {
    setStep((s) => Math.min(STEPS.length - 1, s + 1));
  }
  function back() {
    setStep((s) => Math.max(0, s - 1));
  }

  const buyer = contactsForAccountQuery.data?.data.find(contact => contact.id === selectedContactId);
  const canNextFrom0 = Boolean(!missingTemplate && (!desk?.source.contactId || desk.source.contactId === selectedContactId) && selectedDeal && supported && products.isSuccess &&
    buyer);
  const canNextFrom1 = lineItems.length > 0 && !Object.keys(lineErrors).length;

  function primaryNext() {
    if (step === 0 && !canNextFrom0) return;
    if (step === 1 && !canNextFrom1) return;
    if (step === 2) {
      void calculatePrice()
        .then(() => next())
        .catch(() => {
          /* CPQ errors surface via global toast */
        });
      return;
    }
    next();
  }

  return (
    <div className="space-y-3">
      <header className="crm-header">
        <h1 className="text-2xl font-semibold text-on-surface">{serviceTicketId || desk ? 'New service estimate' : 'New quote'}</h1>
        {desk && <p>Desk case #{desk.number}. Select an open deal for this account. Billing requires independent approval after resolution and delivery.</p>}
        {serviceTicketId && <p>Choose a deal for the ticket customer. After acceptance, an independent approver must release billing for the completed work.</p>}
        <p className="text-sm text-on-surface-variant">
          Four-step builder: customer, products, CPQ pricing, then review and create.
        </p>
      </header>

      <ol className="flex flex-wrap gap-2 border-b border-outline-variant pb-4">
        {STEPS.map((s, i) => (
          <li key={s.id}>
            <button
              type="button"
              aria-current={i === step ? 'step' : undefined}
              onClick={() => setStep(i)} disabled={i > step || cpqPrice.isPending}
              className={cn(
                'flex items-center gap-2 rounded-lg border px-3 py-2 text-start text-sm transition',
                step === i
                  ? 'border-outline bg-inverse-surface text-white'
                  : 'border-outline-variant bg-surface text-on-surface hover:border-outline-variant'
              )}
            >
              <span
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold',
                  step === i ? 'bg-surface text-on-surface' : 'bg-surface-container-high text-on-surface-variant'
                )}
              >
                {i + 1}
              </span>
              <span>
                <span className="block font-semibold">{s.title}</span>
                <span
                  className={cn(
                    'hidden text-xs sm:block',
                    step === i ? 'text-white' : 'text-on-surface-variant'
                  )}
                >
                  {s.subtitle}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ol>

      {step === 0 ? (
        <section className="rounded-lg border border-outline-variant bg-surface p-4">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-on-surface">Deal</h2>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <FormField label="Search deals">
              {({ id }) => (
                <Input
                  id={id}
                  placeholder="Search by name..."
                  value={dealSearch}
                  onChange={(e) => setDealSearch(e.target.value)}
                />
              )}
            </FormField>
            <FormField label="Select deal">
              {({ id }) => (
                <select
                  id={id}
                  value={selectedDealId}
                  onChange={(e) => {
                    if (lineItems.length && !window.confirm('Switch deals and clear these quote lines?')) return;
                    seed.current = null;
                    setAcceptedPrice('');
                    setLineItems([]);
                    setOmissionReview('');
                    setSelectedContactId('');
                    setSelectedDealId(e.target.value);
                  }}
                  className="h-9 rounded-md border border-outline-variant bg-surface px-3 text-sm"
                >
                  <option value="">— Select deal —</option>
                  {options.map((deal) => (
                    <option key={deal.id} value={deal.id}>
                      {deal.name}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>
          {dealsQuery.isError && <p role="alert">Could not load deals. <button type="button" className="underline" onClick={() => void dealsQuery.refetch()}>Retry</button></p>}
          {dealsQuery.isSuccess && !options.length && !selectedDealId && (
            <p role="status" className="mt-3 text-sm">
              {dealSearch ? 'No matching open deals. Try a different search.' : 'Choose an open deal to start a quote. '}
              {!dealSearch && <Link href="/deals/new" className="underline">Create a deal</Link>}
            </p>
          )}
          {selectedDeal && !selectedDeal.accountId && (
            <p role="alert">Link the <Link className="underline" href={'/deals/' + selectedDeal.id}>deal</Link> to an account before choosing a buyer.</p>
          )}
          {selectedDeal?.accountId && (
            <div className="mt-3 text-sm">
              {!desk?.source.contactId && <FormField label="Search account contacts">
                {({ id }) => <Input id={id} value={buyerSearch} onChange={e => {
                  setSelectedContactId('');
                  setBuyerSearch(e.target.value);
                }} />}
              </FormField>}
              {contactsForAccountQuery.isLoading && <p role="status">Loading buyers…</p>}
              {contactsForAccountQuery.isError && <p role="alert">Could not load buyers. <button type="button" className="underline" onClick={() => void contactsForAccountQuery.refetch()}>Retry</button></p>}
              {contactsForAccountQuery.isSuccess && !contactsForAccountQuery.data.data.length && (
                <p role="status">{buyerSearch ? 'No matching buyers. Try a different search.' : (
                  <>No buyers available. Link a <Link href="/contacts" className="underline">contact</Link> to this account, then <button type="button" className="underline" onClick={() => void contactsForAccountQuery.refetch()}>refresh buyers</button>.</>
                )}</p>
              )}
              {templatesQuery.isError && <p role="alert">Could not load templates. <button type="button" className="underline" onClick={() => void templatesQuery.refetch()}>Retry</button> or continue without one.</p>}
            </div>
          )}
          {selectedDeal ? (
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <FormField label="Buyer receiving this quote" required>
                {({ id }) => (
                  <select
                    id={id}
                    value={selectedContactId}
                    disabled={Boolean(desk?.source.contactId)}
                    onChange={(e) => setSelectedContactId(e.target.value)}
                    className="h-9 rounded-md border border-outline-variant bg-surface px-3 text-sm"
                  >
                    <option value="">Choose the buyer</option>
                    {(contactsForAccountQuery.data?.data ?? []).filter(c => !desk?.source.contactId || c.id === desk.source.contactId).map((c) => (
                      <option key={c.id} value={c.id}>
                        {`${c.firstName ?? ''} ${c.lastName ?? ''}`.trim() || c.email || 'Unnamed buyer'}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
              <FormField label="Quote template (applies terms + boilerplate)">
                {({ id }) => (
                  <select
                    id={id}
                    value={selectedTemplateId}
                    onChange={(e) => applyTemplate(e.target.value)}
                    className="h-9 rounded-md border border-outline-variant bg-surface px-3 text-sm"
                  >
                    <option value="">Workspace default</option>
                    {missingTemplate && <option value={selectedTemplateId} disabled>Unavailable template</option>}
                    {activeTemplates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}{t.version ? ' · v' + t.version : ''}{t.isDefault ? ' (default)' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
            </div>
          ) : null}
          {manageTemplates && <Link target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-sm text-primary underline" href="/settings/quote-automation#templates">Import a Word layout or edit templates in a new tab</Link>}
          <div className="mt-3 max-w-xs">
            <FormField label="Quote currency">
              {() => (
                <select aria-label="Quote currency"
                  className="rounded-md border border-outline-variant bg-surface px-3 py-2 text-sm"
                  value={selectedCurrency}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (lineItems.length && value !== selectedCurrency) {
                      if (!window.confirm('Changing currency clears existing prices. Add the products in the new currency?')) return;
                      setLineItems([]);
                    }
                    if (value !== selectedCurrency) {
                      setOmissionReview('');
                      setAcceptedPrice('');
                    }
                    setSelectedCurrency(value);
                  }}
                >
                  {Array.from(new Set([
                    ...SUPPORTED_CURRENCIES.map(item => item.code), 'QAR', 'KWD', selectedCurrency,
                    ...(process.env.NEXT_PUBLIC_NEXUS_FINANCE_LEDGER_CURRENCIES ?? '').split(',')
                      .map(code => code.trim()).filter(code => currencyDigits(code) !== 2),
                  ])).map(code => <option key={code} value={code}>{code}</option>)}
                </select>
              )}
            </FormField>
          </div>
        </section>
      ) : null}

      {step === 1 ? (
        <section className="rounded-lg border border-outline-variant bg-surface p-4">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-on-surface">Line items · {currency}</h2>
          <KitPicker currency={currency} add={addProduct}/>
          <div className="mt-3 flex flex-col gap-3 md:flex-row md:items-center">
            <Input
              placeholder="Search product..."
              aria-label="Search products"
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              className="md:max-w-md"
            />
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {productsQuery.isLoading && <p role="status">Loading products…</p>}
            {productsQuery.isError && <p role="alert">Could not load products. <button type="button" className="underline" onClick={() => void productsQuery.refetch()}>Retry</button></p>}
            {productsQuery.isSuccess && !productsQuery.data.data.length && (
              <p role="status">{productSearch ? 'No matching products. Try a different search.' : (
                <>No active products. <Link href="/products" className="underline">Open the product catalog</Link></>
              )}</p>
            )}
            {(productsQuery.data?.data ?? []).slice(0, 12).map((p) => {
              const amount = priceIn(p, currency);
              return <button
                key={p.id}
                type="button"
                disabled={amount === undefined}
                onClick={() => amount !== undefined && addProduct({...p, listPrice:amount})}
                className="rounded-md border border-outline-variant px-2 py-1 text-xs hover:bg-surface-container-low disabled:opacity-60"
              >
                {(uiArabic && p.nameAr ? p.nameAr : p.name)} · {amount === undefined
                  ? 'No current ' + currency + ' price' : formatCurrency(amount, currency)}
              </button>;
            })}
          </div>
          <div className="mt-4 overflow-x-auto rounded-md border border-outline-variant">
            <table className="min-w-full text-sm">
              <thead className="bg-surface-container-low text-xs uppercase tracking-wide text-on-surface-variant">
                <tr>
                  <th className="px-3 py-2 text-start">Product</th>
                  <th className="px-3 py-2 text-end">Qty</th>
                  <th className="px-3 py-2 text-end">List</th>
                  <th className="px-3 py-2 text-end">Unit</th>
                  <th className="px-3 py-2 text-end">Disc %</th>
                  <th className="px-3 py-2 text-end">Line</th>
                  <th className="px-3 py-2 text-end"> </th>
                </tr>
              </thead>
              <tbody>
                {lineItems.map((line) => (
                  <tr key={line.key} className="border-t border-outline-variant">
                    <td className="px-3 py-2">{line.productName}</td>
                    <td className="px-3 py-2 text-end">
                      <Input
                        type="number"
                        min={1}
                        aria-label={`Quantity for ${line.productName}`}
                        invalid={!!lineErrors[line.key + '-quantity']}
                        aria-describedby={lineErrors[line.key + '-quantity'] ? line.key + '-quantity' : undefined}
                        value={line.enteredQuantity ?? line.quantity}
                        onChange={(e) =>
                          setLineItems((prev) =>
                            prev.map((l) =>
                              l.key === line.key
                                ? {
                                    ...l,
                                    quantity: Number(e.target.value), enteredQuantity: e.target.value,
                                  }
                                : l
                            )
                          )
                        }
                        className="ms-auto w-20 text-end"
                      />
                      {lineErrors[`${line.key}-quantity`] ? (
                        <p id={line.key + '-quantity'} role="alert" className="mt-1 text-xs text-error">{lineErrors[`${line.key}-quantity`]}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-end">
                      {formatCurrency(line.listPrice, currency)}
                    </td>
                    <td className="px-3 py-2 text-end">
                      <Input
                        type="number"
                        min={0}
                        step={10 ** -currencyDigits(currency)}
                        aria-label={`Unit price for ${line.productName}`}
                        invalid={!!lineErrors[line.key + '-unitPrice']}
                        aria-describedby={lineErrors[line.key + '-unitPrice'] ? line.key + '-unitPrice' : undefined}
                        value={line.enteredPrice ?? line.unitPrice}
                        onChange={(e) =>
                          setLineItems((prev) =>
                            prev.map((l) =>
                              l.key === line.key
                                ? {
                                    ...l,
                                    unitPrice: Number(e.target.value), enteredPrice: e.target.value,
                                  }
                                : l
                            )
                          )
                        }
                        className="ms-auto w-28 text-end"
                      />
                      {lineErrors[`${line.key}-unitPrice`] ? (
                        <p id={line.key + '-unitPrice'} role="alert" className="mt-1 text-xs text-error">{lineErrors[`${line.key}-unitPrice`]}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-end">
                      {lineErrors[line.key + '-unitPrice'] ? '—' : line.listPrice > 0
                        ? Math.max(
                            0,
                            Math.min(
                              100,
                              ((line.listPrice - line.unitPrice) / line.listPrice) * 100
                            )
                          ).toFixed(1)
                        : '0.0'}
                    </td>
                    <td className="px-3 py-2 text-end">
                      {lineErrors[line.key + '-quantity'] || lineErrors[line.key + '-unitPrice'] ? '—' :
                        formatCurrency(line.quantity * line.unitPrice, currency)}
                    </td>
                    <td className="px-3 py-2 text-end">
                      <Button
                        type="button"
                        variant="destructive"
                        aria-label={'Remove ' + line.productName}
                        onClick={() =>
                          setLineItems((prev) =>
                            prev.filter((l) => l.key !== line.key)
                          )
                        }
                      >
                        Remove
                      </Button>
                    </td>
                  </tr>
                ))}
                {lineItems.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-on-surface-variant">
                      Add products from the chips above.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {step === 2 ? (
        <section className="rounded-lg border border-outline-variant bg-surface p-4">
          <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-on-surface">CPQ pricing · {currency}</h2>
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <FormField label="Payment terms">
              {({ id }) => (
                <select
                  id={id}
                  value={paymentTerms}
                  onChange={(e) => setPaymentTerms(e.target.value)}
                  className="h-9 rounded-md border border-outline-variant bg-surface px-3 text-sm"
                >
                  {!['NET_30','NET_60','NET_0','PREPAID'].includes(paymentTerms) && <option value={paymentTerms}>{paymentTerms}</option>}
                  <option value="NET_30">NET_30</option>
                  <option value="NET_60">NET_60</option>
                  <option value="NET_0">NET_0</option>
                  <option value="PREPAID">PREPAID</option>
                </select>
              )}
            </FormField>
            <FormField label="Promo code">
              {({ id }) => (
                <Input
                  id={id}
                  value={promoCodeInput}
                  onChange={(e) => setPromoCodeInput(e.target.value)}
                />
              )}
            </FormField>
            <div className="flex items-end">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const code = promoCodeInput.trim();
                  if (!code) return;
                  setAppliedPromos((prev) =>
                    prev.includes(code) ? prev : [...prev, code]
                  );
                  setPromoCodeInput('');
                }}
              >
                Apply promo
              </Button>
            </div>
          </div>
          {appliedPromos.length > 0 ? (
            <p className="mt-2 text-xs text-on-surface-variant">
              Applied promos: {appliedPromos.join(', ')}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              onClick={() => void calculatePrice()}
              isLoading={cpqPrice.isPending}
            >
              Run CPQ
            </Button>
            <span className="text-xs text-on-surface-variant">
              Computes waterfall, floor warnings, and approval flags.
            </span>
          </div>
          {!pricingResult ? <p role="status" className="mt-4 text-sm">Run CPQ to calculate discounts, tax and the current total before review.</p> :
          <div className="mt-4 rounded-md border border-outline-variant p-3 text-sm">
            <p>
              Subtotal:{' '}
              {formatCurrency(pricingResult.totals.subtotal, currency)}
            </p>
            <p>
              Discount:{' '}
              {formatCurrency(pricingResult?.discountTotal ?? 0, currency)}
            </p>
            {pricingResult?.appliedRules?.map(rule => <p key={rule}>{rule}</p>)}
            {pricingResult?.taxWarnings?.map(warning => <p key={warning} role="status">{warning}</p>)}
            <p>Tax: {formatCurrency(pricingResult?.taxTotal ?? 0, currency)}</p>
            <p className="font-semibold text-on-surface">
              Total:{' '}
              {pricingResult ? formatCurrency(pricingResult.total, currency) : 'Recalculate pricing'}
            </p>
          </div>}
          {pricingResult?.floorPriceWarnings?.length ? (
            <div className="mt-3 rounded-md border border-warning/40 bg-warning-container p-3 text-sm text-on-warning-container">
              <p className="font-semibold">Floor price warnings</p>
              <ul className="mt-1 list-disc ps-5">
                {pricingResult.floorPriceWarnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {pricingResult?.approvalRequired ? (
            <div className="mt-3 rounded-md border border-error/40 bg-error-container p-3 text-sm text-on-error-container">
              <p className="font-semibold">Approval required before this quote can be sent to the customer.</p>
              <div className="mt-3 grid gap-3 md:grid-cols-3">
                <label className="text-xs font-semibold uppercase tracking-wide">
                  Discount reason
                  <select
                    className="mt-1 h-9 w-full rounded-md border border-error/30 bg-surface px-3 text-sm normal-case text-on-surface"
                    value={discountReasonCode}
                    onChange={(e) => setDiscountReasonCode(e.target.value)}
                  >
                    <option value="COMPETITIVE_MATCH">Competitive match</option>
                    <option value="STRATEGIC_ACCOUNT">Strategic account</option>
                    <option value="VOLUME_COMMITMENT">Volume commitment</option>
                    <option value="MULTI_YEAR_COMMITMENT">Multi-year commitment</option>
                    <option value="NEW_LOGO_ACQUISITION">New logo acquisition</option>
                    <option value="RENEWAL_SAVE">Renewal save</option>
                    <option value="EXECUTIVE_EXCEPTION">Executive exception</option>
                    <option value="MARKET_ENTRY">Market entry</option>
                    <option value="BUNDLE_NEGOTIATION">Bundle negotiation</option>
                    <option value="PAYMENT_TERMS_TRADEOFF">Payment terms trade-off</option>
                  </select>
                </label>
                <label className="text-xs font-semibold uppercase tracking-wide">
                  Win probability if approved
                  <Input
                    className="mt-1 bg-surface"
                    type="number"
                    min={0}
                    max={100}
                    value={winningProbability}
                    onChange={(e) => setWinningProbability(e.target.value)}
                  />
                </label>
                <label className="text-xs font-semibold uppercase tracking-wide md:col-span-3">
                  Business reason
                  <Textarea
                    className="mt-1 bg-surface"
                    rows={2}
                    value={discountReasonNotes}
                    onChange={(e) => setDiscountReasonNotes(e.target.value)}
                    placeholder="Why this discount is justified..."
                  />
                </label>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {step === 3 ? (
        <section className="space-y-4">
          <div className="rounded-lg border border-outline-variant bg-surface p-4">
            <h2 ref={heading} tabIndex={-1} className="text-sm font-semibold text-on-surface">Review · {currency}</h2>
            {pricingResult?.taxWarnings?.map(warning => <p key={warning} role="alert" className="mt-2 text-sm text-amber-800">
              {warning} Check the buyer’s tax region and applicable rate before creating this quote.
            </p>)}
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <FormField label="Quote name">
                {({ id }) => (
                  <Input
                    id={id}
                    value={quoteName}
                    onChange={(e) => setQuoteName(e.target.value)}
                    placeholder={selectedDeal ? `Quote for ${selectedDeal.name}` : ''}
                  />
                )}
              </FormField>
              <FormField label="Valid until">
                {({ id }) => (
                  <Input
                    id={id}
                    type="date"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                  />
                )}
              </FormField>
            </div>
            <p className="mt-3 text-sm">Payment terms · {paymentTerms}</p>
            <FormField label="Terms and conditions" className="mt-3">
              {({ id }) => <Textarea id={id} rows={5} maxLength={10000} value={quoteTerms}
                onChange={e => setQuoteTerms(e.target.value)} />}
            </FormField>
            <FormField label="Notes" className="mt-3">
              {({ id }) => (
                <Textarea
                  id={id}
                  rows={3}
                  maxLength={5000}
                  value={quoteNotes}
                  onChange={(e) => setQuoteNotes(e.target.value)}
                />
              )}
            </FormField>
          </div>
          <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4 text-sm text-on-surface">
            <h3 className="font-semibold">Check the quote before saving</h3>
            <dl className="my-3 grid gap-3 sm:grid-cols-3">
              <div><dt className="text-on-surface-variant">Linked deal</dt><dd>{selectedDeal?.name ?? 'Choose a deal'}</dd></div>
              <div><dt className="text-on-surface-variant">Buyer</dt><dd>{[buyer?.firstName, buyer?.lastName].filter(Boolean).join(' ') || buyer?.email || 'Review buyer'}</dd></div>
              <div><dt className="text-on-surface-variant">Template</dt><dd>{chosenTemplate?.name || (missingTemplate ? 'Unavailable' : 'Workspace default')}</dd></div>
            </dl>
            <ul aria-label="Calculated quote lines" className="mb-3 divide-y border-y">
              {pricingResult?.items?.map((line, index) => <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
                <span>{line.productName}</span>
                <span>{line.quantity} × {formatCurrency(line.unitPrice, currency)}</span>
                <span>Net {formatCurrency(line.total, currency)}</span>
                <span>Tax {line.taxPercent}% · {formatCurrency(line.taxAmount, currency)}</span>
              </li>)}
            </ul>
            {pricingResult && <>
              <p>Discount {formatCurrency(pricingResult.totals.discountAmount, currency)} · Tax {formatCurrency(pricingResult.totals.taxAmount, currency)}</p>
              {pricingResult.baseCurrency && pricingResult.baseTotal != null && <p>
                Base currency total · {pricingResult.baseCurrency} {formatCurrency(pricingResult.baseTotal, pricingResult.baseCurrency)}
                {pricingResult.exchangeRate != null && ' at ' + pricingResult.exchangeRate + ' ' + pricingResult.baseCurrency + ' per ' + currency}
              </p>}
            </>}
            <p className="mt-1">
              <strong>Lines:</strong> {pricingResult?.items?.length ?? lineItems.length} ·{' '}
              <strong>Total including tax:</strong>{' '}
              {pricingResult ? formatCurrency(pricingResult.total, currency) : 'Recalculate pricing'}
            </p>
          </div>
        </section>
      ) : null}

      {missingTemplate && <p role="alert">The selected template is unavailable. Return to the first step and choose an active template or the workspace default.</p>}
      {linked.isError && !listed && <p role="alert">Could not open this deal. Select another deal or retry.</p>}
      {selectedDealId && products.isError && (accessDenied(products.error)
        ? <p role="alert">Quote creation requires access to this deal’s products and pricing. Ask your manager for access or choose another deal.</p>
        : <p role="alert">Could not load deal products. Please <button type="button" onClick={() => void products.refetch()}>retry</button>.</p>)}
      {!supported && <p role="alert">Commercial documents do not support {currency}. Choose another currency to continue.</p>}
      {stale.length > 0 && <section role="alert" className="rounded-md border border-warning p-3 text-sm">
        <p>Deal terms changed for {stale.map(line => line.productName).join(', ')}. Refresh deal lines to continue.</p>
        <button type="button" className="underline" onClick={() => {
          setLineItems(current => [...dealQuoteLines(dealLines, currency), ...current.filter(line => !line.fromDeal)]);
          setAcceptedPrice('');
          setOmissionReview('');
          setStep(1);
        }}>Reload deal prices and quantities, keeping manually added products</button>
      </section>}
      {exceptions.length > 0 && !stale.length && <section className="rounded-md border border-warning p-3 text-sm">
        <h3 className="font-semibold">Deal lines excluded from this quote</h3>
        <ul className="mb-2 list-disc ps-5">{exceptions.map(line =>
          <li key={line.id}>{line.name} · {line.reason}</li>)}</ul>
        <label><input type="checkbox" checked={!omissionsPending} onChange={e => setOmissionReview(e.target.checked ? omissionKey : '')} /> I agree to omit these lines.</label>
      </section>}
      {step >= 2 && pricingResult?.approvalRequired && <section role="status" className="text-sm">
        <strong>Approval required · {pricingResult.requiredApprovalLevel} level(s)</strong>
        <p>{pricingResult.policy.requiredApprovers.join(' → ')}</p>
        <ul>{pricingResult.approvalReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
      </section>}
      {step >= 2 && pricingResult?.priceReview && <section className="rounded-md border border-warning p-3 text-sm">
        <h3 className="font-semibold">Review recalculated prices</h3>
        {pricingResult.discrepancies.map(item => <p className="my-2" key={item.index}>
          Line {item.index + 1} · {lineItems[item.index]?.productName} · Requested {currency} {item.requested}, calculated {currency} {item.calculated}. {item.reason}
        </p>)}
        <label><input type="checkbox" checked={acceptedPrice === pricingResult.priceReview}
          onChange={e => setAcceptedPrice(e.target.checked ? pricingResult.priceReview ?? '' : '')} /> I accept the calculated unit prices.</label>
      </section>}
      {step > 0 && pricingResult && selectedDeal && lineItems.length > 0 && (
        <LiveMarginPreviewCard live accountId={selectedDeal.accountId} dealId={selectedDeal.id}
          currency={currency} items={pricedItems} {...pricingScope} paymentTerms={paymentTerms} appliedPromos={appliedPromos} />
      )}

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-outline-variant pt-4">
        <Button type="button" variant="secondary" onClick={back} disabled={step === 0}>
          Back
        </Button>
        <div className="flex gap-2">
          {step < STEPS.length - 1 ? (
            <Button
              type="button"
              onClick={primaryNext}
              disabled={
                (step === 0 && !canNextFrom0) ||
                (step === 1 && !canNextFrom1) ||
                (step === 2 && (!selectedDeal || lineItems.length === 0))
              }
              isLoading={step === 2 && cpqPrice.isPending}
            >
              {step === 2 ? 'Run CPQ & continue' : 'Next step'}
            </Button>
          ) : (
            <Button
              type="button"
              onClick={() => submitQuote.mutate()}
              isLoading={submitQuote?.isPending}
              disabled={!canNextFrom0 || omissionsPending || !supported || !pricingResult || Boolean(pricingResult.priceReview && pricingResult.priceReview !== acceptedPrice) || !selectedDeal || !selectedContactId || lineItems.length === 0}
            >
              Create quote
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
} 
