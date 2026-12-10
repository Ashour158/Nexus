import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, NotFoundError, requirePermission } from '@nexus/service-utils';
import type { FinancePrisma } from '../prisma.js';
import { invoiceDocumentModel, quoteDocumentModel } from '../lib/pdf/from-records.js';
import { renderRevenueDocumentPdf } from '../lib/pdf/revenue-document.js';
import type { DocumentParty } from '../lib/pdf/revenue-document.js';

/**
 * Quote and invoice PDF download.
 *
 * Rendered in-process by the PDF writer (`lib/pdf`) rather than by launching
 * headless Chromium, so a document download cannot fail because a browser in the
 * container is missing or crashed, and the output is deterministic.
 *
 * The buyer block comes from a `PartyDirectory` so this route does not pretend
 * the finance database owns customer names: in production it asks CRM, and when
 * CRM cannot be reached the document still renders with the identifiers finance
 * does own (account id, tax registration) instead of failing the download.
 */

export interface PartyDirectory {
  /** Buyer block for an account; `null` when the directory has no record. */
  buyer(tenantId: string, accountId: string): Promise<DocumentParty | null>;
}

export interface DocumentPartiesOptions {
  /** The seller block printed on every document. */
  seller(tenantId: string): Promise<DocumentParty> | DocumentParty;
  directory?: PartyDirectory;
}

const IdParamsSchema = z.object({ id: z.string().min(1) });

function fallbackBuyer(accountId: string, country?: string | null): DocumentParty {
  return {
    name: 'Account ' + accountId,
    addressLines: country ? [country] : undefined,
  };
}

/**
 * Default seller block: the tenant's own company details from env config. A
 * per-tenant company profile is a later concern; the env block is what the
 * deployment already knows, and a document must not print an empty seller.
 */
export function envSellerParty(_tenantId: string): DocumentParty {
  const name = process.env.DOCUMENT_SELLER_NAME ?? 'Nexus';
  const address = (process.env.DOCUMENT_SELLER_ADDRESS ?? '')
    .split('|')
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    name,
    addressLines: address.length > 0 ? address : undefined,
    taxId: process.env.DOCUMENT_SELLER_TAX_ID || undefined,
    email: process.env.DOCUMENT_SELLER_EMAIL || undefined,
    phone: process.env.DOCUMENT_SELLER_PHONE || undefined,
  };
}

/**
 * CRM-backed buyer directory. Uses the CRM internal account endpoint with the
 * caller's own JWT so tenant scope and RBAC stay CRM's decision, exactly like the
 * activities proxy in `lib/crm-activities-client.ts`.
 */
export function createCrmPartyDirectory(opts: {
  authorization?: string;
  fetchImpl?: typeof fetch;
}): PartyDirectory {
  return {
    async buyer(_tenantId: string, accountId: string): Promise<DocumentParty | null> {
      const base = (process.env.CRM_SERVICE_URL ?? 'http://localhost:3001').replace(/\/$/, '');
      const apiBase = base.endsWith('/api/v1') ? base : base + '/api/v1';
      const doFetch = opts.fetchImpl ?? fetch;
      try {
        const res = await doFetch(apiBase + '/accounts/' + encodeURIComponent(accountId), {
          headers: opts.authorization ? { Authorization: opts.authorization } : {},
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as {
          data?: { name?: string; billingAddress?: Record<string, string | null>; taxId?: string };
        };
        const account = body.data;
        if (!account?.name) return null;
        const address = account.billingAddress
          ? [
              account.billingAddress.street,
              account.billingAddress.city,
              account.billingAddress.country,
            ].filter((part): part is string => !!part)
          : [];
        return { name: account.name, addressLines: address, taxId: account.taxId ?? undefined };
      } catch {
        return null;
      }
    },
  };
}

export async function registerRevenueDocumentRoutes(
  app: FastifyInstance,
  prisma: FinancePrisma,
  parties: DocumentPartiesOptions
): Promise<void> {
  async function buyerFor(
    tenantId: string,
    accountId: string,
    country?: string | null
  ): Promise<DocumentParty> {
    if (parties.directory) {
      const found = await parties.directory.buyer(tenantId, accountId);
      if (found) return found;
    }
    return fallbackBuyer(accountId, country);
  }

  await app.register(async (r) => {
    r.get(
      '/quotes/:id/document.pdf',
      { preHandler: requirePermission(PERMISSIONS.QUOTES.READ) },
      async (request, reply) => {
        const jwt = request.user as { tenantId: string; sub: string };
        const params = IdParamsSchema.safeParse(request.params);
        if (!params.success) throw new NotFoundError('Quote', 'invalid id');

        const quote = await prisma.quote.findFirst({
          where: { id: params.data.id, tenantId: jwt.tenantId },
        });
        if (!quote) throw new NotFoundError('Quote', params.data.id);

        const account = await prisma.account.findFirst({
          where: { id: quote.accountId, tenantId: jwt.tenantId },
        });
        const buyer = await buyerFor(jwt.tenantId, quote.accountId, account?.country ?? null);
        const model = quoteDocumentModel(quote as never, {
          seller: await parties.seller(jwt.tenantId),
          buyer,
        });
        const pdf = renderRevenueDocumentPdf(model);
        return reply
          .header('Content-Type', 'application/pdf')
          .header(
            'Content-Disposition',
            'inline; filename="' + model.number + '.pdf"'
          )
          .send(pdf);
      }
    );

    r.get(
      '/invoices/:id/document.pdf',
      { preHandler: requirePermission(PERMISSIONS.INVOICES.READ) },
      async (request, reply) => {
        const jwt = request.user as { tenantId: string; sub: string };
        const params = IdParamsSchema.safeParse(request.params);
        if (!params.success) throw new NotFoundError('Invoice', 'invalid id');

        const invoice = await prisma.invoice.findFirst({
          where: { id: params.data.id, tenantId: jwt.tenantId },
        });
        if (!invoice) throw new NotFoundError('Invoice', params.data.id);

        const account = await prisma.account.findFirst({
          where: { id: invoice.accountId, tenantId: jwt.tenantId },
        });
        const buyer = await buyerFor(jwt.tenantId, invoice.accountId, account?.country ?? null);
        const model = invoiceDocumentModel(invoice as never, {
          seller: await parties.seller(jwt.tenantId),
          buyer,
        });
        const pdf = renderRevenueDocumentPdf(model);
        return reply
          .header('Content-Type', 'application/pdf')
          .header(
            'Content-Disposition',
            'inline; filename="' + model.number + '.pdf"'
          )
          .send(pdf);
      }
    );
  });
}
