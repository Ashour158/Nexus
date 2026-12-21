import type { NexusProducer } from '@nexus/kafka';
import type { DataPrisma } from '../prisma.js';
import { applyReviewedChange, type Review } from './import-changes.js';
import { externalKey, reserveIdentity } from './import-identity.js';
import { createCrmRow, initialStage } from './import-crm.js';
import { parseCsv } from '../lib/csv.js';
import { CRM_IMPORT_MODULES, applyTransform, getModuleConfig, validateRow } from '../lib/import-modules.js';

type FieldMap = Record<string, string>;
/** Optional per-target-field transforms, e.g. `{ email: 'lowercase' }`. */
type TransformMap = Record<string, string>;

interface RowError {
  row: number;
  error: string;
}

/** Rows are processed in chunks so a large file never blocks the event loop. */
const CHUNK_SIZE = 100;
/** Cap the persisted error report so a bad file can't bloat the DB row. */
const MAX_ERRORS = 5000;

export function createImportService(prisma: DataPrisma, producer?: NexusProducer) {
  return {
    async createJob(
      tenantId: string,
      module: string,
      fileName: string,
      createdBy: string,
      fieldMap: FieldMap
    ) {
      return prisma.$transaction(async tx => {
        const job = await tx.importJob.create({
          data: { tenantId, module, fileName, createdBy, fieldMap, status: 'PENDING' },
        });
        await tx.fieldAuditLog.create({ data: {
          tenantId, module: 'data-exchange', recordId: job.id, changedBy: createdBy,
          fieldName: 'import.queued', newValue: JSON.stringify({ module, schemaVersion: 1 }),
        } });
        return job;
      });
    },

    /**
     * Parse the uploaded CSV, apply the column→field mapping, validate each
     * row, and persist leads, contacts, accounts and deals through the CRM create API.
     *
     * Fail-open: a bad row is recorded in the per-row error report and skipped;
     * it never fails the whole job. Any unexpected error marks the job FAILED
     * but is caught so the request/service never crashes.
     */
    async processJob(jobId: string, csvBuffer: Buffer, transforms?: TransformMap, authorization?: string, reviews: Review[] = []) {
      try {
        const job = await prisma.importJob.findUnique({ where: { id: jobId } });
        if (!job) return null;

        const fieldMap = (job.fieldMap as FieldMap) ?? {};
        const config = getModuleConfig(job.module);

        await prisma.importJob.update({
          where: { id: jobId },
          data: { status: 'PROCESSING' },
        });

        let parsed: ReturnType<typeof parseCsv>;
        try {
          parsed = parseCsv(new TextDecoder('utf-8', { fatal: true }).decode(csvBuffer));
          if (CRM_IMPORT_MODULES.some(name => name === job.module)) {
            if (parsed.rows.length > MAX_ERRORS) throw new Error('Upload up to 5,000 rows per file.');
            if (Object.keys(fieldMap).some(column => !parsed.headers.includes(column))) {
              throw new Error('A mapped column is missing from the file.');
            }
            if (new Set(Object.values(fieldMap)).size !== Object.keys(fieldMap).length) {
              throw new Error('Each destination field may be mapped only once.');
            }
          }
        } catch (err) {
          await prisma.importJob.update({
            where: { id: jobId },
            data: {
              status: 'FAILED',
              errors: [
                {
                  row: 0,
                  error: `CSV parse failed: ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              completedAt: new Date(),
            },
          });
          return prisma.importJob.findUnique({ where: { id: jobId } });
        }

        const totalRows = parsed.rows.length;
        let imported = 0;
        let failed = 0;
        const errors: RowError[] = [];

        const crm = CRM_IMPORT_MODULES.some(name => name === job.module);
        let stage: ReturnType<typeof initialStage> | undefined;
        const defaultStage = () => stage ??= initialStage(job, authorization);
        const seen = new Set<string>();
        const reviewed = new Map(reviews.map(item => [item.keyHash, item]));
        const chunkSize = crm ? 5 : CHUNK_SIZE;
        const deadline = Date.now() + 15 * 60_000;
        for (let start = 0; start < parsed.rows.length; start += chunkSize) {
          if (crm && Date.now() >= deadline) {
            for (let i = start; i < totalRows; i++) errors.push({ row: i + 2, error: 'Time limit reached. Row was not submitted.' });
            failed += totalRows - start;
            break;
          }
          const chunk = parsed.rows.slice(start, start + chunkSize);

          await Promise.all(
            chunk.map(async (row, offset) => {
              // 1-based, header-aware row number for the error report.
              const rowNumber = start + offset + 2;
              try {
                // Apply column→field mapping. Keys are CSV columns, values are
                // target field names. Fall back to identity if no map given.
                const mapped: Record<string, string> = Object.create(null);
                if (Object.keys(fieldMap).length > 0) {
                  for (const [csvKey, targetKey] of Object.entries(fieldMap)) {
                    mapped[targetKey] = row[csvKey] ?? '';
                  }
                } else {
                  Object.assign(mapped, row);
                }

                // Apply optional per-field transforms (from a mapping template)
                // before validation/coercion runs.
                if (transforms) {
                  for (const [targetKey, transform] of Object.entries(transforms)) {
                    if (targetKey in mapped) {
                      mapped[targetKey] = applyTransform(mapped[targetKey], transform);
                    }
                  }
                }

                const identity = crm ? mapped.externalId : undefined;
                if (identity !== undefined) delete mapped.externalId;
                const result = validateRow(config, mapped);
                if (!result.ok) {
                  failed += 1;
                  if (errors.length < MAX_ERRORS) {
                    errors.push({ row: rowNumber, error: result.error });
                  }
                  return;
                }

                if (crm) {
                  const review = identity !== undefined ? reviewed.get(externalKey(job.tenantId, job.module, identity).keyHash) : undefined;
                  if (review && identity !== undefined) {
                    await applyReviewedChange(prisma, job, authorization, result.value, identity, review, rowNumber);
                  } else await createCrmRow(job, result.value, authorization, seen, defaultStage,
                    identity === undefined ? undefined : () => reserveIdentity(prisma, job, identity));
                } else if (producer) {
                  await producer
                    .publish(config.topic, {
                      type: config.eventType,
                      tenantId: job.tenantId,
                      payload: {
                        ...result.value,
                        source: 'import',
                        module: job.module,
                        importJobId: job.id,
                        createdBy: job.createdBy,
                      },
                    })
                    .catch((err) => {
                      throw err instanceof Error ? err : new Error(String(err));
                    });
                }
                imported += 1;
              } catch (err) {
                failed += 1;
                if (errors.length < MAX_ERRORS) {
                  errors.push({
                    row: rowNumber,
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
              }
            })
          );

          // Persist incremental progress so the SSE status endpoint can report it.
          await prisma.importJob
            .update({
              where: { id: jobId },
              data: { totalRows, imported, failed },
            })
            .catch(() => undefined);
        }

        const status = imported === 0 ? 'FAILED' : 'COMPLETED';
        return await prisma.$transaction(async tx => {
          const finished = await tx.importJob.update({
            where: { id: jobId, tenantId: job.tenantId },
            data: {
              status, totalRows, imported, failed,
              errors: errors.sort((a, b) => a.row - b.row) as unknown as object[],
              completedAt: new Date(),
            },
          });
          await tx.fieldAuditLog.create({ data: {
            tenantId: job.tenantId, module: 'data-exchange', recordId: jobId, changedBy: job.createdBy,
            fieldName: 'import.finished', newValue: JSON.stringify({ module: job.module, status, totalRows, imported, failed }),
          } });
          return finished;
        });
      } catch (err) {
        // Fail-open: never let an unexpected error escape and crash the service.
        console.warn(`[import] processJob ${jobId} failed:`, err);
        await prisma.importJob
          .update({
            where: { id: jobId },
            data: {
              status: 'FAILED',
              errors: [
                { row: 0, error: err instanceof Error ? err.message : String(err) },
              ],
              completedAt: new Date(),
            },
          })
          .catch(() => undefined);
        return null;
      }
    },

    async getJob(tenantId: string, id: string) {
      return prisma.importJob.findFirst({ where: { tenantId, id } });
    },

    async listJobs(
      tenantId: string,
      module: string | undefined,
      page: number,
      limit: number
    ) {
      const where = { tenantId, module };
      const [data, total] = await Promise.all([
        prisma.importJob.findMany({
          where,
          skip: (page - 1) * limit,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
        prisma.importJob.count({ where }),
      ]);
      return { data, total, page, limit };
    },
  };
}
