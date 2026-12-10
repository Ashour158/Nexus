import { describe, expect, it } from 'vitest';
import { SALES_REPORTS } from '../index.js';
import { assertReadOnly, ReportQueryError } from '../execute.js';
import type { SalesReportParams } from '../types.js';
import { emptyExecutor } from './helpers.js';

const TENANT = 'tenant_abc';
const HOSTILE_TENANT = `t'); DROP TABLE "Deal"; --`;
const HOSTILE_PIPELINE = `p' OR 1=1 --`;

const BASE: SalesReportParams = {
  tenantId: TENANT,
  from: new Date('2026-09-01T00:00:00.000Z'),
  to: new Date('2026-12-01T00:00:00.000Z'),
  pipelineId: null,
  ownerId: null,
};

describe.each(SALES_REPORTS.map((r) => [r.key, r] as const))('%s report SQL', (_key, report) => {
  it('builds only read-only single statements', () => {
    const queries = report.build(BASE);
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(() => assertReadOnly(query.sql)).not.toThrow();
      expect(query.sql).toMatch(/^\s*(with|select)/i);
    }
  });

  it('scopes every query to the tenant as bind parameter $1', () => {
    for (const query of report.build(BASE)) {
      expect(query.params[0]).toBe(TENANT);
      expect(query.sql).toContain('"tenantId" = $1');
    }
  });

  it('passes filters as parameters and never inlines them', () => {
    const queries = report.build({
      ...BASE,
      tenantId: HOSTILE_TENANT,
      pipelineId: HOSTILE_PIPELINE,
      ownerId: `o" OR "1"="1`,
    });
    for (const query of queries) {
      expect(query.sql).not.toContain('DROP');
      expect(query.sql).not.toContain('OR 1=1');
      expect(query.sql).not.toContain(HOSTILE_TENANT);
      expect(query.params).toContain(HOSTILE_TENANT);
    }
  });

  it('describes exactly the sections it returns', async () => {
    const described = report.describe().map((s) => s.key);
    const run = await report.run(emptyExecutor(), BASE);
    expect(run.sections.map((s) => s.key)).toEqual(described);
  });

  it('returns only keys its columns declare', async () => {
    const run = await report.run(emptyExecutor(), BASE);
    for (const section of run.sections) {
      const declared = new Set(section.columns.map((c) => c.key));
      for (const row of section.rows) {
        for (const key of Object.keys(row)) {
          expect(declared.has(key), `${section.key} row key ${key} is not a declared column`).toBe(true);
        }
      }
    }
  });

  it('reports a timing entry for every query it ran', async () => {
    const exec = emptyExecutor();
    const run = await report.run(exec, BASE);
    expect(run.queries.map((q) => q.name)).toEqual(exec.calls.map((c) => c.name));
  });
});

describe('assertReadOnly', () => {
  it('rejects writes', () => {
    expect(() => assertReadOnly('DELETE FROM "Deal"')).toThrow(ReportQueryError);
    expect(() => assertReadOnly('UPDATE "Deal" SET amount = 0')).toThrow(ReportQueryError);
  });

  it('rejects stacked statements', () => {
    expect(() => assertReadOnly('SELECT 1; SELECT 2')).toThrow(ReportQueryError);
  });

  it('accepts a single statement with a trailing semicolon', () => {
    expect(() => assertReadOnly('SELECT 1;')).not.toThrow();
    expect(() => assertReadOnly('WITH x AS (SELECT 1) SELECT * FROM x')).not.toThrow();
  });
});
