import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SALES_REPORTS } from '../index.js';
import type { ReportQuery } from '../execute.js';
import type { SalesReportParams } from '../types.js';

/**
 * The reports build SQL by hand against the CRM tables, which live in another
 * service's Prisma schema. Nothing at compile time connects the two, so a
 * renamed column would only surface as a 500 in production, at report time.
 *
 * These checks close that gap without a database: every table, alias and
 * column the report SQL names has to exist in services/crm-service's schema,
 * and the index DDL has to agree with the Prisma index declarations it claims
 * to mirror.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const CRM_SCHEMA = resolve(HERE, '../../../../../crm-service/prisma/schema.prisma');
const INDEX_DDL = resolve(HERE, '../../../../prisma/crm-read/indexes.sql');

interface Model {
  fields: Set<string>;
  /** Prisma field -> database column, for fields carrying @map. */
  columns: Set<string>;
}

function parseSchema(source: string): Map<string, Model> {
  const models = new Map<string, Model>();
  let current: Model | null = null;
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('//')) continue;
    const open = /^model\s+(\w+)\s*\{/.exec(line);
    if (open) {
      current = { fields: new Set(), columns: new Set() };
      models.set(open[1], current);
      continue;
    }
    if (!current) continue;
    if (line === '}') {
      current = null;
      continue;
    }
    const field = /^(\w+)\s+\S/.exec(line);
    if (!field) continue;
    current.fields.add(field[1]);
    current.columns.add(field[1]);
    const mapped = /@map\("([^"]+)"\)/.exec(line);
    if (mapped) current.columns.add(mapped[1]);
  }
  return models;
}

const models = parseSchema(readFileSync(CRM_SCHEMA, 'utf8'));

const params: SalesReportParams = {
  tenantId: 'tenant_a',
  from: new Date('2026-10-01T00:00:00.000Z'),
  to: new Date('2026-12-01T00:00:00.000Z'),
  pipelineId: 'pipe_1',
  ownerId: 'user_1',
};

function allQueries(): Array<{ report: string; query: ReportQuery }> {
  return SALES_REPORTS.flatMap((report) =>
    report.build(params).map((query) => ({ report: report.key, query }))
  );
}

const queries = allQueries();

describe('report SQL matches the CRM schema', () => {
  it('finds the CRM models it needs', () => {
    // Guards the parser itself: an empty map would make every check below pass.
    for (const model of ['Deal', 'Activity', 'Stage', 'Pipeline', 'User']) {
      expect(models.has(model), `${model} missing from ${CRM_SCHEMA}`).toBe(true);
    }
    expect(models.get('Deal')!.fields.has('actualCloseDate')).toBe(true);
  });

  it('names only tables that exist in the schema', () => {
    const unknown: string[] = [];
    for (const { report, query } of queries) {
      for (const match of query.sql.matchAll(/(?:FROM|JOIN)\s+"(\w+)"/g)) {
        if (!models.has(match[1])) unknown.push(`${report}: table "${match[1]}"`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('names only columns that exist on the aliased table', () => {
    const unknown: string[] = [];
    for (const { report, query } of queries) {
      const aliases = new Map<string, string>();
      for (const match of query.sql.matchAll(/(?:FROM|JOIN)\s+"(\w+)"\s+(?:AS\s+)?(\w+)/g)) {
        aliases.set(match[2], match[1]);
      }
      // CTEs are built in the same statement, so their columns are the aliases
      // they select; those are checked where they are defined, not here.
      const ctes = new Set(
        [...query.sql.matchAll(/(?:WITH|,)\s+(\w+)\s+AS\s*\(/g)].map((m) => m[1])
      );
      for (const match of query.sql.matchAll(/(?:FROM|JOIN)\s+(\w+)\s+(?:AS\s+)?(\w+)/g)) {
        if (ctes.has(match[1])) aliases.set(match[2], 'CTE');
      }
      expect(aliases.size, `${report} names no tables`).toBeGreaterThan(0);

      for (const match of query.sql.matchAll(/\b(\w+)\."(\w+)"/g)) {
        const [, prefix, column] = match;
        const table = aliases.get(prefix) ?? (models.has(prefix) ? prefix : undefined);
        if (!table) {
          unknown.push(`${report}: "${prefix}" is not a table or alias in this query`);
          continue;
        }
        if (table === 'CTE') continue;
        const model = models.get(table)!;
        if (!model.columns.has(column)) {
          unknown.push(`${report}: ${table}.${column} is not in the schema`);
        }
      }
    }
    expect(unknown).toEqual([]);
  });

  it('binds every value and leaves none in the statement text', () => {
    for (const { report, query } of queries) {
      const placeholders = [...query.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      if (placeholders.length === 0) {
        expect(query.params, `${report}: params without placeholders`).toEqual([]);
        continue;
      }
      const highest = Math.max(...placeholders);
      expect(highest, `${report}: ${highest} placeholders, ${query.params.length} params`).toBe(
        query.params.length
      );
      for (let n = 1; n <= highest; n += 1) {
        expect(placeholders, `${report}: $${n} is never used`).toContain(n);
      }
      for (const value of query.params) {
        if (typeof value === 'string' && value.length >= 4) {
          expect(query.sql.includes(`'${value}'`), `${report}: inlined ${value}`).toBe(false);
        }
      }
    }
  });
});

describe('report indexes', () => {
  const ddl = readFileSync(INDEX_DDL, 'utf8');
  const indexes = [...ddl.matchAll(/CREATE INDEX IF NOT EXISTS "(\w+)"\s+ON "(\w+)"\s*\(([^)]*)\)/g)].map(
    (m) => ({
      name: m[1],
      table: m[2],
      columns: [...m[3].matchAll(/"(\w+)"/g)].map((c) => c[1]),
    })
  );

  it('parses the DDL', () => {
    expect(indexes.length).toBeGreaterThanOrEqual(5);
  });

  it('indexes real columns on real tables', () => {
    const bad: string[] = [];
    for (const index of indexes) {
      const model = models.get(index.table);
      if (!model) {
        bad.push(`${index.name}: no table ${index.table}`);
        continue;
      }
      for (const column of index.columns) {
        if (!model.columns.has(column)) bad.push(`${index.name}: no column ${index.table}.${column}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('is declared in the Prisma schema under the same name', () => {
    // The file promises the two can never drift apart; this is that promise.
    const schema = readFileSync(CRM_SCHEMA, 'utf8');
    const missing = indexes.filter((index) => !schema.includes(`map: "${index.name}"`));
    expect(missing.map((i) => i.name)).toEqual([]);
  });
});
