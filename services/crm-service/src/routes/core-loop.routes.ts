/**
 * Core CRM loop routes.
 *
 * These are the endpoints the web app's core screens already call. Before this
 * file they pointed at nothing: the web proxy posted CSV imports to
 * `/api/v1/contacts/bulk` and `/api/v1/deals/import`, and neither route existed
 * in this service. The only import engine in the platform lives in data-service
 * and it does not write CRM rows, it publishes contact.created / account.created
 * / lead.created to Kafka, which crm-service does not consume. So an import
 * reported success and created nothing.
 *
 * These handlers write the records here, in this service, so a failed import
 * fails visibly with a per-row error instead of silently publishing an event
 * that nothing reads.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { JwtPayload } from '@nexus/shared-types';
import { PERMISSIONS, requirePermission, ValidationError } from '@nexus/service-utils';
import type { NexusProducer } from '@nexus/kafka';
import type { CrmPrisma } from '../prisma.js';
import { createContactsService } from '../services/contacts.service.js';
import { createDealsService } from '../services/deals.service.js';
import { createAccountsService } from '../services/accounts.service.js';

const PLACEHOLDER_ACCOUNT_NAME = 'Imported contacts';

const BulkContactsBodySchema = z.object({
  contacts: z.array(z.record(z.unknown())).min(1).max(5000),
});

const BulkAccountsBodySchema = z.object({
  accounts: z.array(z.record(z.unknown())).min(1).max(5000),
});

const DealsImportJsonSchema = z.object({
  rows: z.array(z.record(z.unknown())).min(1).max(5000),
});

interface RowError {
  row: number;
  error: string;
}

function str(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function isEmail(value: string | undefined): boolean {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function splitName(row: Record<string, unknown>): { firstName?: string; lastName?: string } {
  const first = str(row.firstName) ?? str(row.first_name);
  const last = str(row.lastName) ?? str(row.last_name);
  if (first && last) return { firstName: first, lastName: last };
  const full = str(row.name) ?? str(row.fullName);
  if (full) {
    const parts = full.split(/\s+/);
    return { firstName: first ?? parts[0], lastName: last ?? (parts.slice(1).join(' ') || parts[0]) };
  }
  return { firstName: first, lastName: last };
}

/** Parses a CSV body into header-keyed rows. Handles quotes and CRLF. */
function parseCsv(text: string): Record<string, unknown>[] {
  const rows: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '"' && quoted && next === '"') {
      cell += '"';
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  const [headers = [], ...dataRows] = rows;
  return dataRows.map((dataRow) =>
    headers.reduce<Record<string, unknown>>((record, header, index) => {
      if (header) record[header] = dataRow[index] ?? '';
      return record;
    }, {})
  );
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export async function registerCoreLoopRoutes(
  app: FastifyInstance,
  prisma: CrmPrisma,
  producer: NexusProducer
): Promise<void> {
  const contacts = createContactsService(prisma, producer);
  const deals = createDealsService(prisma, producer);
  const accounts = createAccountsService(prisma, producer);

  /**
   * Contacts imported without an account still have to land somewhere: the
   * Contact model requires accountId. One placeholder account per tenant keeps
   * the import honest and reversible, rather than inventing a fake parent for
   * every row.
   */
  async function placeholderAccountId(tenantId: string, ownerId: string): Promise<string> {
    const existing = await prisma.account.findFirst({
      where: { tenantId, name: PLACEHOLDER_ACCOUNT_NAME },
      select: { id: true },
    });
    if (existing) return existing.id;
    const created = await prisma.account.create({
      data: { tenantId, ownerId, name: PLACEHOLDER_ACCOUNT_NAME },
      select: { id: true },
    });
    return created.id;
  }

  async function defaultPipelineStage(
    tenantId: string
  ): Promise<{ pipelineId: string; stageId: string } | null> {
    const pipeline =
      (await prisma.pipeline.findFirst({
        where: { tenantId, isDefault: true },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      })) ??
      (await prisma.pipeline.findFirst({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
        select: { id: true },
      }));
    if (!pipeline) return null;
    const stage = await prisma.stage.findFirst({
      where: { tenantId, pipelineId: pipeline.id },
      orderBy: { order: 'asc' },
      select: { id: true },
    });
    if (!stage) return null;
    return { pipelineId: pipeline.id, stageId: stage.id };
  }

  await app.register(
    async (r) => {
      /** POST /contacts/bulk — the CSV import path the contacts screen posts to. */
      r.post(
        '/contacts/bulk',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.CREATE) },
        async (request, reply) => {
          const parsed = BulkContactsBodySchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid import body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const errors: RowError[] = [];
          let created = 0;
          let placeholder: string | undefined;

          for (const [index, row] of parsed.data.contacts.entries()) {
            const rowNumber = index + 2; // 1-based, and the header is line 1
            try {
              const { firstName, lastName } = splitName(row);
              if (!firstName || !lastName) {
                errors.push({ row: rowNumber, error: 'firstName and lastName are required' });
                continue;
              }
              const ownerId = str(row.ownerId) ?? jwt.sub;
              let accountId = str(row.accountId);
              if (!accountId) {
                placeholder = placeholder ?? (await placeholderAccountId(jwt.tenantId, jwt.sub));
                accountId = placeholder;
              }
              const email = str(row.email);
              await contacts.createContact(jwt.tenantId, {
                firstName,
                lastName,
                ownerId,
                accountId,
                email: isEmail(email) ? email : undefined,
                phone: str(row.phone),
                mobile: str(row.mobile),
                jobTitle: str(row.jobTitle),
                department: str(row.department),
                city: str(row.city),
                country: str(row.country),
                address: str(row.address),
                linkedInUrl: str(row.linkedInUrl),
              } as never);
              created += 1;
            } catch (error) {
              errors.push({
                row: rowNumber,
                error: error instanceof Error ? error.message : 'Unknown error',
              });
            }
          }

          return reply.code(created > 0 ? 201 : 400).send({
            success: created > 0,
            count: created,
            imported: created,
            errors,
          });
        }
      );

      /** POST /accounts/bulk — the accounts CSV import path. */
      r.post(
        '/accounts/bulk',
        { preHandler: requirePermission(PERMISSIONS.ACCOUNTS.CREATE) },
        async (request, reply) => {
          const parsed = BulkAccountsBodySchema.safeParse(request.body);
          if (!parsed.success) {
            throw new ValidationError('Invalid import body', parsed.error.flatten());
          }
          const jwt = request.user as JwtPayload;
          const errors: RowError[] = [];
          let created = 0;
          for (const [index, row] of parsed.data.accounts.entries()) {
            const rowNumber = index + 2;
            try {
              const name = str(row.name) ?? str(row.accountName) ?? str(row.company);
              if (!name) {
                errors.push({ row: rowNumber, error: 'name is required' });
                continue;
              }
              const website = str(row.website);
              await accounts.createAccount(jwt.tenantId, {
                name,
                ownerId: str(row.ownerId) ?? jwt.sub,
                website: website && /^https?:\/\//.test(website) ? website : undefined,
                phone: str(row.phone),
                industry: str(row.industry),
              } as never);
              created += 1;
            } catch (error) {
              errors.push({
                row: rowNumber,
                error: error instanceof Error ? error.message : 'Unknown error',
              });
            }
          }
          return reply.code(created > 0 ? 201 : 400).send({
            success: created > 0,
            count: created,
            imported: created,
            errors,
          });
        }
      );

      /** POST /deals/import — accepts JSON {rows} or a raw CSV body. */
      r.post(
        '/deals/import',
        { preHandler: requirePermission(PERMISSIONS.DEALS.CREATE) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const contentType = request.headers['content-type'] ?? '';
          let rows: Record<string, unknown>[] = [];
          if (String(contentType).includes('application/json')) {
            const parsed = DealsImportJsonSchema.safeParse(request.body);
            if (!parsed.success) {
              throw new ValidationError('Invalid import body', parsed.error.flatten());
            }
            rows = parsed.data.rows;
          } else {
            rows = parseCsv(typeof request.body === 'string' ? request.body : '');
          }
          if (rows.length === 0) {
            throw new ValidationError('No rows to import');
          }

          const fallback = await defaultPipelineStage(jwt.tenantId);
          const rowSuppliesStage = rows.some((row) => str(row.pipelineId) && str(row.stageId));
          if (!fallback && !rowSuppliesStage) {
            // Nothing to attach a deal to: refuse up front rather than counting
            // rows that could never land anywhere.
            throw new ValidationError(
              'This tenant has no pipeline stage to import deals into. Create a pipeline with at least one stage, or send pipelineId and stageId on every row.'
            );
          }
          const errors: RowError[] = [];
          let created = 0;
          let placeholder: string | undefined;

          for (const [index, row] of rows.entries()) {
            const rowNumber = index + 2;
            try {
              const name = str(row.name) ?? str(row.dealName);
              if (!name) {
                errors.push({ row: rowNumber, error: 'name is required' });
                continue;
              }
              let accountId = str(row.accountId);
              if (!accountId) {
                placeholder = placeholder ?? (await placeholderAccountId(jwt.tenantId, jwt.sub));
                accountId = placeholder;
              }
              const pipelineId = str(row.pipelineId) ?? fallback?.pipelineId;
              const stageId = str(row.stageId) ?? fallback?.stageId;
              if (!pipelineId || !stageId) {
                errors.push({
                  row: rowNumber,
                  error: 'no pipeline or stage exists for this tenant yet',
                });
                continue;
              }
              const amount = Number(str(row.amount) ?? 0);
              const expectedCloseDate = str(row.expectedCloseDate);
              await deals.createDeal(jwt.tenantId, {
                name,
                accountId,
                pipelineId,
                stageId,
                ownerId: str(row.ownerId) ?? jwt.sub,
                amount: Number.isFinite(amount) ? amount : 0,
                currency: (str(row.currency) ?? 'USD').toUpperCase().slice(0, 3),
                probability: Number.isFinite(Number(str(row.probability)))
                  ? Number(str(row.probability))
                  : undefined,
                expectedCloseDate:
                  expectedCloseDate && !Number.isNaN(Date.parse(expectedCloseDate))
                    ? new Date(expectedCloseDate).toISOString()
                    : undefined,
                source: 'IMPORT',
                contactIds: [],
                customFields: {},
                tags: [],
              } as never);
              created += 1;
            } catch (error) {
              errors.push({
                row: rowNumber,
                error: error instanceof Error ? error.message : 'Unknown error',
              });
            }
          }

          return reply.code(created > 0 ? 201 : 400).send({
            success: created > 0,
            count: created,
            imported: created,
            errors,
          });
        }
      );

      /** GET /deals/export — the CSV the deals screen downloads. */
      r.get(
        '/deals/export',
        { preHandler: requirePermission(PERMISSIONS.DEALS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const rows = await prisma.deal.findMany({
            where: { tenantId: jwt.tenantId },
            orderBy: { createdAt: 'desc' },
            take: 10000,
          });
          const fields = [
            'id',
            'name',
            'accountId',
            'ownerId',
            'pipelineId',
            'stageId',
            'amount',
            'currency',
            'probability',
            'status',
            'forecastCategory',
            'expectedCloseDate',
            'createdAt',
            'updatedAt',
          ] as const;
          const header = fields.join(',');
          const body = rows
            .map((deal) =>
              fields
                .map((field) => csvCell((deal as unknown as Record<string, unknown>)[field]))
                .join(',')
            )
            .join('\n');
          return reply
            .header('Content-Type', 'text/csv; charset=utf-8')
            .header('Content-Disposition', 'attachment; filename="deals.csv"')
            .send(`${header}\n${body}\n`);
        }
      );

      /** POST /contacts/duplicates/scan — the scan the duplicates screen triggers. */
      r.post(
        '/contacts/duplicates/scan',
        { preHandler: requirePermission(PERMISSIONS.CONTACTS.READ) },
        async (request, reply) => {
          const jwt = request.user as JwtPayload;
          const found = await prisma.contact.findMany({
            where: { tenantId: jwt.tenantId, isActive: true },
            select: { id: true, firstName: true, lastName: true, email: true, emailHash: true },
          });
          const buckets = new Map<string, typeof found>();
          for (const contact of found) {
            const key = contact.emailHash ?? (contact.email ? contact.email.toLowerCase() : undefined);
            if (!key) continue;
            const bucket = buckets.get(key);
            if (bucket) bucket.push(contact);
            else buckets.set(key, [contact]);
          }
          const groups = [...buckets.values()]
            .filter((bucket) => bucket.length > 1)
            .map((bucket) => ({
              key: bucket[0].emailHash ?? bucket[0].email ?? bucket[0].id,
              records: bucket,
            }));
          return reply.send({ success: true, data: { groups, scanned: found.length } });
        }
      );
    },
    { prefix: '/api/v1' }
  );
}
