import { describe, expect, it } from 'vitest';
import { starters, starterCsv, accountDirectory, restorePhones, uploadCsv, importState, mappingError, readCsv, rejectedCsv, suggestTarget, type ImportJob } from './migration';

const job: ImportJob = {
  status: 'COMPLETED', totalRows: 2, imported: 1, failed: 1, errors: [{ row: 3, error: 'Missing name' }],
};

describe('Migration', () => {
  it('keeps addresses of rows after blank lines', () => {
    const input = readCsv('Company,Industry\nNile,Food\n\nCairo,Technology');
    expect(input.rows).toEqual([['Nile', 'Food'], ['', ''], ['Cairo', 'Technology']]);
  });

  it('keeps quoted CSV and rejected logical row numbers aligned', () => {
    const input = readCsv('Company,Industry\r\n"Nile, Inc.","Food\nRetail"\n,Technology');
    expect(input.rows[0]).toEqual(['Nile, Inc.', 'Food\nRetail']);
    expect(rejectedCsv(input, job)).toEqual('"Company","Industry","Row number","Error"\r\n"","Technology","3","Missing name"');
    expect(rejectedCsv(input, { ...job, failed: 2 })).toBeNull();
    expect(() => readCsv('A,A\nx,y')).toThrow(/unique/);
    expect(() => readCsv('A,B\n"partial')).toThrow(/quote/);
  });

  it('restores international phone numbers on retry without unescaping formulas', () => {
    const input = readCsv('Company,Phone,Website\nGood,1,ok\n=unsafe,+201000000002,invalid');
    const report = rejectedCsv(input, job)!;
    expect(report).toContain("'+201000000002");
    const reupload = readCsv(report.replace('invalid', 'https://example.test'));
    const parsed = restorePhones(reupload, ['name', 'phone', 'website']);
    expect(readCsv(uploadCsv(parsed)).rows).toEqual([["'=unsafe", '+201000000002', 'https://example.test', '3', 'Missing name']]);
    const formula = readCsv("Phone\n'+1+2");
    expect(restorePhones(formula, ['phone'])).toBe(formula);
  });

  it('exports every visible company ID and keeps similarly named companies distinct', async () => {
    const csv = await accountDirectory(async page => ({
      data: [{ id: 'id-' + page, name: 'Nile, Inc.', website: 'site-' + page }], totalPages: 2,
    }));
    expect(readCsv(csv)).toEqual({ headers: ['Company', 'Website', 'accountId'],
      rows: [['Nile, Inc.', 'site-1', 'id-1'], ['Nile, Inc.', 'site-2', 'id-2']] });
    await expect(accountDirectory(async () => ({ data: [], totalPages: 0 }))).rejects.toThrow('Import accounts');
  });

  it('requires distinct fields valid for the chosen destination', () => {
    expect(suggestTarget('accounts', 'Company Name')).toBe('name');
    expect(suggestTarget('contacts', 'Account Name')).toBe('');
    expect(mappingError('accounts', ['name', '', 'website'])).toBe('');
    expect(mappingError('contacts', ['name'])).toBeTruthy();
    expect(mappingError('contacts', ['firstName'])).toContain('lastName');
    expect(mappingError('accounts', ['name', 'name'])).toBeTruthy();
  });

  it('distinguishes partial, failed and completed jobs', () => {
    expect(importState(job)).toBe('partial');
    expect(importState({ ...job, status: 'FAILED' })).toBe('failed');
    expect(importState({ ...job, status: 'PROCESSING' })).toBe('running');
    expect(importState({ ...job, imported: 2, failed: 0 })).toBe('complete');
    expect(importState({ ...job, imported: 0, failed: 2 })).toBe('failed');
  });
});

it('offers three distinct starter files and recognizes deal fields', () => {
  expect(starters).toHaveLength(3);
  for (const entity of ['leads', 'accounts', 'contacts', 'deals', 'tasks', 'activities'] as const) {
    const files = starters.map(example => starterCsv(entity, example));
    expect(new Set(files).size).toBe(3);
    for (const file of files) {
      const { headers, rows } = readCsv(file);
      expect(headers).toContain('externalId');
      expect(headers).not.toContain('probability');
      expect(rows[0]![headers.indexOf('externalId')]).toBe('REPLACE_WITH_EXTERNAL_ID');
      expect(mappingError(entity, headers.map(h => suggestTarget(entity, h)))).toBe('');
    }
  }
  expect(suggestTarget('deals', 'Opportunity Name')).toBe('name');
  expect(mappingError('deals', ['name', 'amount', 'currency'])).toContain('accountId');
  expect(mappingError('deals', ['name', 'accountId', 'amount', 'currency', 'stageId'])).toContain('pipelineId');
});
