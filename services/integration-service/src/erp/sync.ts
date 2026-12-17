import { currentInternalServiceToken } from '@nexus/service-utils';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type NexusProducer, TOPICS } from '@nexus/kafka';
import type { ErpSyncEntry, Prisma } from '../../../../node_modules/.prisma/integration-client/index.js';
import type { IntegrationPrisma } from '../prisma.js';
import { assertMapping, calculateAging, credit, customer, Decimal, destination, document, MappingError, request,
  type Destination, type ErpAdapter } from './contracts.js';
import { createHttpFinanceGateway } from '../services/finance-gateway.js';
import { odoo } from './odoo.js';
import { daftra } from './daftra.js';

export function adapter(config: Destination, fetcher: typeof fetch): ErpAdapter {
  switch (config.provider) {
    case 'odoo': return odoo(config, fetcher);
    case 'daftra': return daftra(config, fetcher);
    default: throw new MappingError('CONNECTOR_NOT_IMPLEMENTED: ' + String(config.provider));
  }
}
export function destinations(source = process.env.ERP_DESTINATIONS_JSON ?? '[]') {
  const configs = z.array(destination).parse(JSON.parse(source));
  const keys = new Set<string>();
  const aging = new Set<string>();
  for (const config of configs) {
    const key = JSON.stringify([config.tenantId, config.legalEntityId]);
    assertMapping(!keys.has(key), 'Configure one ERP per legal entity');
    keys.add(key);
    // Finance holds one profile per customer, independent of legal entity.
    assertMapping(!config.agingSource || !aging.has(config.tenantId), 'Choose one consolidated AR source per tenant');
    if (config.agingSource) aging.add(config.tenantId);
  }
  return configs;
}
export function retry(attempt: number, error: unknown, now: Date) {
  const failed = attempt >= 8 || error instanceof MappingError || error instanceof z.ZodError;
  return {
    status: failed ? 'FAILED' : 'PENDING',
    lastError: error instanceof MappingError ? error.message : error instanceof z.ZodError ? 'Malformed ERP data' : 'ERP handoff unavailable',
    nextAttemptAt: new Date(now.getTime() + 30000 * 2 ** (attempt - 1)),
  };
}
type Kind = 'QUOTE' | 'CUSTOMER' | 'INVOICE' | 'CREDIT_NOTE' | 'PAYMENT' | 'AGING' | 'PULL_PAYMENTS' | 'PULL_AGING';

export function createLedger(
  prisma: IntegrationPrisma, producer: Pick<NexusProducer, 'publish'>, config: Destination,
  fetcher = fetch, driver = adapter(config, fetcher),
) {
  const { tenantId, legalEntityId, provider } = config;
  const scope = { tenantId, legalEntityId, provider };
  const db = prisma.erpSyncEntry;
  // No provider calls before a durable insert. Uncertain network responses are
  // recovered via the same remote reference on retry, including after a crash.
  async function enqueue(kind: Kind, sourceKey: string, payload: object) {
    const identity = { ...scope, kind, sourceKey };
    await db.createMany({ data: [{ ...identity, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue }], skipDuplicates: true });
  }
  async function mapped(kind: Kind, sourceKey: string) {
    const entry = await db.findFirst({ where: { ...scope, kind, sourceKey, status: 'SYNCED' } });
    if (!entry?.externalId) throw new Error('Waiting for ERP mapping');
    return { payload: entry.payload, id: entry.externalId };
  }
  async function consume(event: { type: string; tenantId: string; payload: unknown }) {
    if (event.tenantId !== tenantId) return;
    const data = z.record(z.string(), z.unknown()).parse(event.payload);
    if (data.legalEntityId && data.legalEntityId !== legalEntityId) return;
    if (event.type === 'account.created') {
      const person = customer.parse({ ...data, accountId: data.accountId ?? data.id });
      await enqueue('CUSTOMER', person.accountId, { ...person, enrich: true });
    } else if (event.type === 'quote.approved') {
      const quoteId = z.string().min(1).parse(data.quoteId);
      await enqueue('QUOTE', quoteId, { quoteId });
    } else if (event.type === 'invoice.cleared') {
      const invoice = document.parse(data);
      if (data.customer) await enqueue('CUSTOMER', invoice.accountId, customer.parse({ ...z.record(z.string(), z.unknown()).parse(data.customer), accountId: invoice.accountId }));
      await enqueue('INVOICE', invoice.invoiceNumber, invoice);
    } else if (event.type === 'credit_note.issued') {
      const note = credit.parse(data);
      await enqueue('CREDIT_NOTE', note.number, { ...note, issuedAt: note.issuedAt ?? new Date().toISOString() });
    } else throw new MappingError('CONNECTOR_NOT_IMPLEMENTED: ' + event.type);
  }
  async function dispatch(entry: ErpSyncEntry) {
    const key = 'nx-' + createHash('sha256').update(JSON.stringify([tenantId, legalEntityId, provider, entry.kind, entry.sourceKey])).digest('hex');
    const data = z.record(z.string(), z.unknown()).parse(entry.payload);
    switch (entry.kind) {
      case 'QUOTE': {
        const finance = createHttpFinanceGateway({ fetchImpl: fetcher });
        const quote = z.object({ accountId: z.string().min(1) }).parse(await finance.getQuote(tenantId, entry.sourceKey));
        await enqueue('CUSTOMER', quote.accountId, { accountId: quote.accountId, enrich: true });
        return null;
      }
      case 'CUSTOMER': {
        if (!data.enrich) return driver.pushCustomer(customer.parse(data), key);
        const token = currentInternalServiceToken();
        if (!token) throw new Error('Missing internal service token');
        const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
        const result = await request(fetcher, base + '/api/v1/internal/accounts/' + encodeURIComponent(entry.sourceKey), {
          headers: { 'x-service-token': token, 'x-tenant-id': tenantId },
        });
        const { data: account } = z.object({ success: z.literal(true), data: z.record(z.string(), z.unknown()) }).parse(result);
        assertMapping(account.id === entry.sourceKey && account.tenantId === tenantId, 'Unexpected CRM account');
        const days = /^(?:net[ _-]?)?(\d{1,3})(?: days)?$/i.exec(String(account.paymentTerms));
        return driver.pushCustomer(customer.parse({
          accountId: account.id, name: account.legalName ?? account.name, email: account.email,
          taxId: account.vatNumber ?? account.taxId,
          address: [account.billingAddressLine1 ?? account.address, account.billingAddressLine2, account.billingCity ?? account.city,
            account.billingCountry ?? account.country].filter(Boolean).join(', ') || undefined,
          creditDays: days ? Number(days[1]) : undefined,
        }), key);
      }
      case 'INVOICE': {
        const invoice = document.parse(data);
        assertMapping(invoice.currency === config.currency, 'Invoice currency mismatch');
        return driver.pushInvoice(invoice, (await mapped('CUSTOMER', invoice.accountId)).id, key);
      }
      case 'CREDIT_NOTE': {
        const note = credit.parse(data);
        // Billing and Finance have independent document numbers. New billing
        // events explicitly carry the linked Finance ID or a missing mapping.
        if (note.financeInvoiceId === null) throw new MappingError('Link the billing invoice to a Finance invoice');
        const base = await db.findFirst({ where: {
          ...scope, kind: 'INVOICE', status: 'SYNCED',
          ...(note.financeInvoiceId ? { payload: { path: ['invoiceId'], equals: note.financeInvoiceId } } : { sourceKey: note.invoiceNumber }),
        } });
        if (!base?.externalId) throw new Error('Waiting for ERP invoice mapping');
        const invoice = document.parse(base.payload);
        assertMapping(note.currency === invoice.currency && invoice.accountId === note.customerId, 'Credit note source mismatch');
        const record = document.parse({
          accountId: invoice.accountId, invoiceId: note.creditNoteId, invoiceNumber: note.number, currency: note.currency,
          issuedAt: data.issuedAt, clearanceUuid: 'Credit for ' + invoice.clearanceUuid,
          lines: [{ description: note.reason ?? 'Credit', quantity: '1', unitPrice: note.amount, taxRate: '0' }],
        });
        return driver.pushCreditNote(record, (await mapped('CUSTOMER', invoice.accountId)).id, key, base.externalId);
      }
      case 'PULL_PAYMENTS':
      case 'PULL_AGING': {
        const aging = entry.kind === 'PULL_AGING';
        const records = await db.findMany({ where: { ...scope, status: 'SYNCED', kind: aging ? 'CUSTOMER' : 'INVOICE' } });
        let incomplete = false;
        for (const row of records) {
          if (!row.externalId) continue;
          try {
            if (aging) {
              const asOf = new Date().toISOString();
              const balance = calculateAging(await driver.pullAging(row.externalId), config.currency, asOf);
              await enqueue('AGING', entry.id + ':' + row.id, { accountId: row.sourceKey, currency: config.currency, ...balance, asOf, provider, legalEntityId });
            } else {
              const invoice = document.parse(row.payload);
              for (const payment of await driver.pullPayments(invoice, row.externalId)) {
                assertMapping(payment.invoiceId === invoice.invoiceId && payment.currency === invoice.currency &&
                  /^\d{1,15}(\.\d{1,8})?$/.test(payment.amount) && new Decimal(payment.amount).dp() <= 2 && new Decimal(payment.amount).gt(0), 'Invalid ERP settlement');
                await enqueue('PAYMENT', payment.externalId, payment);
              }
            }
          } catch { incomplete = true; }
        }
        if (incomplete) throw new Error('Incomplete ERP pull');
        return null;
      }
      case 'PAYMENT':
        await producer.publish(TOPICS.PAYMENTS, { type: 'payment.received', tenantId, payload: {
          tenantId, financeInvoiceId: data.invoiceId, paymentId: key, provider, amount: data.amount,
          currency: data.currency, method: data.method, paidAt: data.paidAt,
        } });
        return key;
      case 'AGING': {
        const token = currentInternalServiceToken();
        if (!token) throw new Error('Missing internal service token');
        const url = (process.env.FINANCE_SERVICE_URL ?? 'http://localhost:3002').replace(/\/$/, '') + '/api/v1/internal/revenue/erp/aging';
        const result = await request(fetcher, url, { method: 'POST', headers: {
          'x-service-token': token, 'x-tenant-id': tenantId, 'x-api-token-id': 'erp:' + provider,
          'idempotency-key': key, 'content-type': 'application/json',
        }, body: JSON.stringify(data) });
        z.object({ success: z.literal(true) }).parse(result);
        return key;
      }
      default: throw new MappingError('CONNECTOR_NOT_IMPLEMENTED: ' + entry.kind);
    }
  }
  async function schedule(now: Date, webhook = false) {
    const minute = Math.floor(now.getTime() / 60_000);
    await enqueue('PULL_PAYMENTS', webhook ? 'hook:' + minute : String(Math.floor(minute / 15)), {});
    if (!webhook && config.agingSource) await enqueue('PULL_AGING', String(Math.floor(minute / 60)), {});
  }
  async function drain(now: Date) {
    const due = { ...scope, status: { in: ['PENDING', 'RUNNING'] }, nextAttemptAt: { lte: now } };
    const rows = await db.findMany({ where: due, take: 50, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    for (const row of rows) {
      const claim = await db.updateMany({ where: { ...due, id: row.id, attempts: row.attempts },
        data: { status: 'RUNNING', attempts: { increment: 1 }, nextAttemptAt: new Date(Date.now() + 300_000) } });
      if (!claim.count) continue;
      const where = { ...scope, id: row.id, status: 'RUNNING', attempts: row.attempts + 1 };
      try {
        const externalId = await dispatch(row);
        await db.updateMany({ where, data: { externalId, status: 'SYNCED', lastError: null } });
      } catch (error) {
        const failure = retry(where.attempts, error, new Date());
        const saved = await db.updateMany({ where, data: failure });
        if (saved.count && failure.status === 'FAILED') await producer.publish(TOPICS.INTEGRATION, {
          type: 'integration.sync.failed', tenantId,
          payload: { tenantId, jobId: row.id, provider, jobType: row.kind, error: failure.lastError },
        });
      }
    }
  }
  return { scope, consume, schedule, drain };
}
