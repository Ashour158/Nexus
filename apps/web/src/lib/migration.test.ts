import { describe, expect, it } from 'vitest';
import { accountDirectory, restorePhones, uploadCsv, importState, mappingError, readCsv, rejectedCsv, suggestTarget, type ImportJob } from './migration';

const job: ImportJob = {
  status: 'COMPLETED', totalRows: 2, imported: 1, failed: 1, errors: [{ row: 3, error: 'Missing name' }],
};

describe('Migration', () => {
  it('keeps quoted CSV and rejected logical row numbers aligned', () => {
    const input = readCsv('Company,Industry\r\n"Nile, Inc.","Food\nRetail"\n,Technology');
    expect(input.rows[0]).toEqual(['Nile, Inc.', 'Food\nRetail']);
    expect(rejectedCsv(input, job)).toEqual('"Company","Industry"\r\n"","Technology"');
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
    expect(readCsv(uploadCsv(parsed)).rows).toEqual([["'=unsafe", '+201000000002', 'https://example.test']]);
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
