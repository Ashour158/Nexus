import { indexPhonePatch } from './phone.js';
import type { CrmPrisma } from '../prisma.js';
import { NexusProducer, TOPICS } from '@nexus/kafka';
import {
  resolveEnrichmentProvider,
  type EnrichmentEntity,
  type EnrichmentProvider,
  type EnrichmentResult,
} from './enrichment/provider.js';
import { getSystemWriteBlockedFields } from './write-guards.js';

/**
 * Enrichment engine.
 *
 * One code path for both entity types: pick a provider, ask it, decide which of
 * its answers may be written, write them, and record exactly what happened on the
 * EnrichmentJob row.
 *
 * THE TWO RULES THAT MATTER
 *   1. Never overwrite an existing value. Enrichment fills blanks; a vendor is
 *      not allowed to replace what a salesperson typed.
 *   2. Never write a field the tenant has restricted. FieldPermission is
 *      evaluated for a writer with no role (see getSystemWriteBlockedFields), and
 *      a restricted field is skipped and recorded, not silently dropped.
 *
 * WHAT THE JOB RECORDS
 *   appliedFields   field -> value that was written
 *   previousValues  field -> value before (null when the field was empty)
 *   skippedFields   [{ field, reason }] for every field deliberately not written
 *   rawData         the provider's answer, for audit and for a later re-run
 * That is the "records what it changed" requirement: a support engineer can
 * answer "why is this contact's phone +15550100" from the job row alone.
 */

export interface EnrichmentRunOptions {
  /** Override the environment-selected provider (tests, backfills). */
  provider?: EnrichmentProvider | null;
  /** Actor recorded on the emitted event; the job is a system write. */
  actorId?: string | null;
}

interface SkippedField {
  field: string;
  reason: 'field-permission' | 'already-populated' | 'provider-empty';
}

export interface EnrichmentOutcome {
  jobId: string;
  status: 'COMPLETED' | 'SKIPPED' | 'FAILED';
  appliedFields: Record<string, unknown>;
  skippedFields: SkippedField[];
  provider: string | null;
  reason?: string;
}

/** Provider field -> column on the entity. Only these are ever written. */
const CONTACT_FIELD_MAP: Record<string, string> = {
  linkedin: 'linkedInUrl',
  phone: 'phone',
  city: 'city',
  country: 'country',
};

const ACCOUNT_FIELD_MAP: Record<string, string> = {
  industry: 'industry',
  employees: 'employeeCount',
  website: 'website',
  description: 'description',
};

function isEmpty(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

function toColumnValue(value: unknown): unknown {
  return value === undefined ? null : value;
}

/**
 * Build the write set for one entity.
 *
 * Pure and exported so the rules above can be tested without a database.
 */
export function planEnrichmentWrites(params: {
  result: EnrichmentResult;
  fieldMap: Record<string, string>;
  existing: Record<string, unknown>;
  restricted: Set<string>;
}): {
  updates: Record<string, unknown>;
  previousValues: Record<string, unknown>;
  skipped: SkippedField[];
} {
  const updates: Record<string, unknown> = {};
  const previousValues: Record<string, unknown> = {};
  const skipped: SkippedField[] = [];

  for (const [providerKey, column] of Object.entries(params.fieldMap)) {
    const value = (params.result as unknown as Record<string, unknown>)[providerKey];
    if (isEmpty(value)) {
      skipped.push({ field: column, reason: 'provider-empty' });
      continue;
    }
    if (params.restricted.has(column)) {
      skipped.push({ field: column, reason: 'field-permission' });
      continue;
    }
    if (!isEmpty(params.existing[column])) {
      skipped.push({ field: column, reason: 'already-populated' });
      continue;
    }
    updates[column] = value;
    previousValues[column] = toColumnValue(params.existing[column]);
  }

  return { updates, previousValues, skipped };
}

async function runEnrichment(
  prisma: CrmPrisma,
  tenantId: string,
  entity: EnrichmentEntity,
  entityId: string,
  producer?: NexusProducer,
  options: EnrichmentRunOptions = {}
): Promise<EnrichmentOutcome | null> {
  const resolved =
    options.provider !== undefined
      ? { provider: options.provider, reason: undefined as string | undefined }
      : resolveEnrichmentProvider();

  const createJob = (status: 'PROCESSING' | 'SKIPPED', extra: Record<string, unknown> = {}) =>
    prisma.enrichmentJob.create({
      data: {
        tenantId,
        entityType: entity.toUpperCase(),
        entityId,
        status: status as never,
        provider: resolved.provider?.name ?? 'none',
        ...extra,
      },
    });

  // No provider configured: record it. A silently dropped request is the
  // failure mode that made the old endpoints look like they worked.
  if (!resolved.provider) {
    const job = await createJob('SKIPPED', {
      errorMessage: resolved.reason ?? 'no enrichment provider configured',
      skippedFields: [],
    });
    return {
      jobId: job.id,
      status: 'SKIPPED',
      appliedFields: {},
      skippedFields: [],
      provider: null,
      reason: resolved.reason,
    };
  }

  const provider = resolved.provider;

  if (entity === 'contact') {
    const contact = await prisma.contact.findFirst({
      where: { id: entityId, tenantId },
      select: {
        id: true,
        email: true,
        accountId: true,
        ownerId: true,
        linkedInUrl: true,
        phone: true,
        mobile: true,
        city: true,
        country: true,
      },
    });
    if (!contact) return null;

    const account = contact.accountId
      ? await prisma.account.findFirst({
          where: { id: contact.accountId, tenantId },
          select: { name: true },
        })
      : null;

    const job = await createJob('PROCESSING');

    try {
      const result = await provider.enrich({
        entity: 'contact',
        email: contact.email ?? undefined,
        company: account?.name ?? undefined,
      });
      if (!result) {
        await prisma.enrichmentJob.update({
          where: { id: job.id },
          data: { status: 'SKIPPED', errorMessage: 'No data found' },
        });
        return {
          jobId: job.id,
          status: 'SKIPPED',
          appliedFields: {},
          skippedFields: [],
          provider: provider.name,
          reason: 'No data found',
        };
      }

      const restricted = await getSystemWriteBlockedFields(prisma, tenantId, 'contact');
      const { updates, previousValues, skipped } = planEnrichmentWrites({
        result,
        fieldMap: CONTACT_FIELD_MAP,
        existing: contact as unknown as Record<string, unknown>,
        restricted,
      });

      if (Object.keys(updates).length > 0) {
        const indexed = { ...updates };
        indexPhonePatch(tenantId, contact, indexed, true);
        await prisma.contact.update({ where: { id: entityId }, data: indexed as never });
        if (producer) {
          await producer
            .publish(TOPICS.CONTACTS, {
              type: 'contact.updated',
              tenantId,
              payload: {
                contactId: entityId,
                accountId: contact.accountId ?? undefined,
                changedFields: Object.keys(updates),
                source: 'enrichment',
              },
            })
            .catch(() => undefined);
        }
      }

      const status = Object.keys(updates).length > 0 ? 'COMPLETED' : 'SKIPPED';
      await prisma.enrichmentJob.update({
        where: { id: job.id },
        data: {
          status: status as never,
          confidence: result.confidence,
          appliedFields: updates as never,
          previousValues: previousValues as never,
          skippedFields: skipped as never,
          rawData: result as never,
          ...(status === 'SKIPPED' ? { errorMessage: 'Nothing to write (all fields populated or restricted)' } : {}),
        },
      });

      return {
        jobId: job.id,
        status,
        appliedFields: updates,
        skippedFields: skipped,
        provider: provider.name,
      };
    } catch (err) {
      await prisma.enrichmentJob.update({
        where: { id: job.id },
        data: {
          status: 'FAILED',
          errorMessage: err instanceof Error ? err.message : 'Unknown error',
        },
      });
      return {
        jobId: job.id,
        status: 'FAILED',
        appliedFields: {},
        skippedFields: [],
        provider: provider.name,
        reason: err instanceof Error ? err.message : 'Unknown error',
      };
    }
  }

  // ── account ────────────────────────────────────────────────────────────────
  const account = await prisma.account.findFirst({
    where: { id: entityId, tenantId },
    select: {
      id: true,
      name: true,
      ownerId: true,
      website: true,
      industry: true,
      employeeCount: true,
      description: true,
    },
  });
  if (!account) return null;

  const job = await createJob('PROCESSING');

  try {
    const result = await provider.enrich({
      entity: 'account',
      name: account.name,
      website: account.website ?? undefined,
    });
    if (!result) {
      await prisma.enrichmentJob.update({
        where: { id: job.id },
        data: { status: 'SKIPPED', errorMessage: 'No data found' },
      });
      return {
        jobId: job.id,
        status: 'SKIPPED',
        appliedFields: {},
        skippedFields: [],
        provider: provider.name,
        reason: 'No data found',
      };
    }

    const restricted = await getSystemWriteBlockedFields(prisma, tenantId, 'account');
    const { updates, previousValues, skipped } = planEnrichmentWrites({
      result,
      fieldMap: ACCOUNT_FIELD_MAP,
      existing: account as unknown as Record<string, unknown>,
      restricted,
    });

    if (Object.keys(updates).length > 0) {
      await prisma.account.update({ where: { id: entityId }, data: updates as never });
      if (producer) {
        await producer
          .publish(TOPICS.ACCOUNTS, {
            type: 'account.updated',
            tenantId,
            payload: {
              accountId: entityId,
              name: account.name,
              ownerId: account.ownerId,
              changedFields: Object.keys(updates),
              source: 'enrichment',
            },
          })
          .catch(() => undefined);
      }
    }

    const status = Object.keys(updates).length > 0 ? 'COMPLETED' : 'SKIPPED';
    await prisma.enrichmentJob.update({
      where: { id: job.id },
      data: {
        status: status as never,
        confidence: result.confidence,
        appliedFields: updates as never,
        previousValues: previousValues as never,
        skippedFields: skipped as never,
        rawData: result as never,
        ...(status === 'SKIPPED' ? { errorMessage: 'Nothing to write (all fields populated or restricted)' } : {}),
      },
    });

    return {
      jobId: job.id,
      status,
      appliedFields: updates,
      skippedFields: skipped,
      provider: provider.name,
    };
  } catch (err) {
    await prisma.enrichmentJob.update({
      where: { id: job.id },
      data: {
        status: 'FAILED',
        errorMessage: err instanceof Error ? err.message : 'Unknown error',
      },
    });
    return {
      jobId: job.id,
      status: 'FAILED',
      appliedFields: {},
      skippedFields: [],
      provider: provider.name,
      reason: err instanceof Error ? err.message : 'Unknown error',
    };
  }
}

export async function enrichContact(
  prisma: CrmPrisma,
  tenantId: string,
  contactId: string,
  producer?: NexusProducer,
  options?: EnrichmentRunOptions
): Promise<EnrichmentOutcome | null> {
  return runEnrichment(prisma, tenantId, 'contact', contactId, producer, options);
}

export async function enrichAccount(
  prisma: CrmPrisma,
  tenantId: string,
  accountId: string,
  producer?: NexusProducer,
  options?: EnrichmentRunOptions
): Promise<EnrichmentOutcome | null> {
  return runEnrichment(prisma, tenantId, 'account', accountId, producer, options);
}
