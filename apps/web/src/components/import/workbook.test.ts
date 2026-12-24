// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { readWorkbook, writeWorkbook } from './workbook';

describe('XLSX exchange', () => {
  it('preserves Arabic, leading zeroes, long identifiers and text that starts with a formula marker', async () => {
    const rows = [['firstName', 'phone', 'accountId', 'company'], ['نور', '00123', '12345678901234567890', '=literal']];
    expect(await readWorkbook(writeWorkbook(rows))).toEqual(rows);
  });

  it('exports KWD totals as numeric measures and preserves large decimals and references as text', async () => {
    const rows = [['total', 'ownerId', 'amount'], ['0.005', '00123', '123456789012345.55']];
    const bytes = writeWorkbook(rows);
    const sheet = XLSX.read(bytes, { type: 'array' }).Sheets.Records!;
    expect(sheet.A2).toMatchObject({ t: 'n', v: 0.005 });
    expect(sheet.B2.t).toBe('s');
    expect(sheet.C2.t).toBe('s');
    expect(await readWorkbook(bytes)).toEqual(rows);
  });

  it('rejects formulas, numeric identifiers and multiple worksheets', async () => {
    for (const cell of [{ f: '1+1', v: 2, t: 'n' }, 12345, 'other']) {
      const book = XLSX.utils.book_new();
      const sheet = XLSX.utils.aoa_to_sheet([['accountId'], [cell]]);
      XLSX.utils.book_append_sheet(book, sheet, 'Records');
      if (cell === 'other') XLSX.utils.book_append_sheet(book, sheet, 'More');
      await expect(readWorkbook(XLSX.write(book, { type: 'array', bookType: 'xlsx', compression: true }))).rejects.toThrow();
    }
  });

  it('rejects malformed ZIPs and oversized worksheets', async () => {
    await expect(readWorkbook(new ArrayBuffer(64))).rejects.toThrow();
    await expect(readWorkbook(writeWorkbook(Array.from({ length: 5002 }, () => ['x'])))).rejects.toThrow('5,000');
  });
});
