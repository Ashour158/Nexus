/**
 * Every GraphQL resolver entry point is classified, and the ones that reach a shared
 * record go through the same sharing helper the HTTP guard uses.
 *
 * WHY A TABLE TEST: the HTTP side has record-sharing-route-table.test.ts, which fails
 * when a new route taking a record id appears without the guard. This is its resolver
 * equivalent. It fails in two ways, both on purpose:
 *   - a resolver exists that this table does not know about (so a new entry point cannot
 *     arrive unclassified), and
 *   - a resolver in a sharing class does not call the sharing helper.
 *
 * It proves the shape, not the decision: that a refused caller is actually refused is
 * proved by the guard tests and by the sharing suite, not by reading the file.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';

const RESOLVERS = join(__dirname, '..', 'graphql', 'resolvers.ts');
const source = readFileSync(RESOLVERS, 'utf8');

/** Sharing classes: the resolver must call the named helper. */
const SHARING = {
  readableLists: { names: ['contacts', 'accounts', 'deals', 'activities', 'leads'], call: 'readableRecords(' },
  readableSingles: { names: ['contact', 'account', 'deal', 'activity', 'lead'], call: 'assertReadableRecord(' },
  creatables: {
    names: ['createContact', 'createAccount', 'createDeal', 'createActivity', 'createLead'],
    call: 'assertCreatable(',
  },
  writables: {
    names: [
      'updateContact', 'deleteContact', 'updateAccount', 'deleteAccount', 'updateDeal', 'deleteDeal',
      'updateActivity', 'deleteActivity', 'updateLead', 'deleteLead',
    ],
    call: 'assertWritableRecord(',
  },
};

/** Resolvers over models with no record-level sharing: they must still require a tenant. */
const PLAIN = {
  names: [
    'pipelines', 'pipeline', 'stages', 'stage', 'notes', 'note',
    'createPipeline', 'updatePipeline', 'deletePipeline',
    'createStage', 'updateStage', 'deleteStage',
    'createNote', 'updateNote', 'deleteNote',
  ],
  call: 'requireTenant(',
};

interface Entry {
  section: 'Query' | 'Mutation';
  name: string;
  body: string;
}

/** Parse `Query: { async name(...) { ... } }` and `Mutation: { ... }` out of the file. */
function entries(): Entry[] {
  const out: Entry[] = [];
  for (const section of ['Query', 'Mutation'] as const) {
    const start = source.indexOf(`  ${section}: {`);
    expect(start, `${section} block not found; the parser has drifted`).toBeGreaterThan(-1);
    const rest = source.slice(start + `  ${section}: {`.length);
    const end = rest.indexOf('\n  },');
    const block = rest.slice(0, end);
    const pattern = /^ {4}async (\w+)\(/gm;
    const matches = [...block.matchAll(pattern)];
    for (let i = 0; i < matches.length; i += 1) {
      const from = matches[i].index ?? 0;
      const to = i + 1 < matches.length ? (matches[i + 1].index ?? block.length) : block.length;
      out.push({ section, name: matches[i][1], body: block.slice(from, to) });
    }
  }
  return out;
}

const all = entries();
const byName = new Map(all.map((entry) => [entry.name, entry]));

describe('the GraphQL resolver table is complete', () => {
  it('parses every resolver the file declares', () => {
    expect(all.length, 'the parser found no resolvers; the shape has drifted').toBe(40);
    expect(new Set(all.map((e) => e.name)).size).toBe(40);
  });

  it('knows every resolver by name, so a new entry point cannot arrive unclassified', () => {
    const known = new Set([...SHARING.readableLists.names, ...SHARING.readableSingles.names, ...SHARING.creatables.names, ...SHARING.writables.names, ...PLAIN.names]);
    const unclassified = all.map((e) => e.name).filter((name) => !known.has(name));
    expect(unclassified, `unclassified resolver(s): ${unclassified.join(', ')}. Add each to a class above and give it a guard.`).toEqual([]);
    const missing = [...known].filter((name) => !byName.has(name));
    expect(missing, `the table names resolver(s) the file no longer has: ${missing.join(', ')}`).toEqual([]);
  });

  for (const [label, group] of Object.entries(SHARING)) {
    it(`${label} call the sharing helper`, () => {
      for (const name of group.names) {
        const entry = byName.get(name);
        expect(entry, `${name} not found`).toBeDefined();
        expect(entry!.body.includes(group.call), `${name} does not call ${group.call}; a record it reaches is not sharing-checked`).toBe(true);
      }
    });
  }

  it('resolvers over models without record sharing still require a tenant', () => {
    for (const name of PLAIN.names) {
      const entry = byName.get(name);
      expect(entry, `${name} not found`).toBeDefined();
      expect(entry!.body.includes(PLAIN.call), `${name} does not call ${PLAIN.call}; an unauthenticated caller would read every tenant`).toBe(true);
    }
  });

  it('no resolver falls back to an unfiltered where clause when the tenant is missing', () => {
    const offenders = all.filter((entry) => /ctx\.tenantId \?/.test(entry.body)).map((entry) => entry.name);
    expect(offenders, `resolver(s) that drop the tenant filter when there is no tenant: ${offenders.join(', ')}`).toEqual([]);
  });

  it('the sharing helpers all come from one module, so the two surfaces cannot drift', () => {
    const imports = source.slice(0, source.indexOf('export const resolvers'));
    expect(imports).toMatch(/from '\.\/sharing-guard\.js'/);
    for (const call of ['assertReadableRecord', 'assertWritableRecord', 'assertCreatable', 'readableRecords', 'requireTenant']) {
      expect(imports.includes(call), `${call} is not imported from ./sharing-guard.js`).toBe(true);
    }
  });
});
