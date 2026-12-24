import { checkArchive } from './office-archive';
import * as XLSX from 'xlsx';

const invalid = () => new Error('Use a plain, unencrypted XLSX workbook with one visible worksheet.');
// Keep identifiers, telephone numbers and custom fields as text. Numeric cells
// are appropriate only for known measures within Excel's 15-digit precision.
const measures = new Set([
  'amount', 'subtotal', 'discountAmount', 'taxAmount', 'total', 'paidAmount', 'creditedAmount',
  'netPayableAmount', 'pendingChequeAmount', 'withholdingAmount', 'outstandingAmount',
  'totalValue', 'baseAmount', 'ratePercent', 'commissionAmount', 'adjustmentDue',
  'quantity', 'unitPrice', 'mrr', 'arr', 'listPrice', 'annualRevenue', 'employeeCount', 'probability',
]);
function numericMeasure(header: string, value: string) {
  return measures.has(header) && /^-?\d+(?:\.\d+)?$/.test(value) &&
    value.replace(/[-.]/g, '').replace(/^0+/, '').length <= 15 && Number.isFinite(Number(value)) &&
    (Number(value) !== 0 || !/[1-9]/.test(value));
}
const maxBytes = 5_000_000;
export async function readWorkbook(buffer: ArrayBuffer) {
  await checkArchive(buffer, 'xlsx');
  const book = XLSX.read(buffer, { type: 'array', cellFormula: true, cellHTML: false, cellText: false, sheetStubs: true });
  if (book.SheetNames.length !== 1 || book.Workbook?.Sheets?.[0]?.Hidden) throw invalid();
  const sheet = book.Sheets[book.SheetNames[0]!]!;
  if (!sheet?.['!ref'] || sheet['!merges']?.length) throw invalid();
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.s.r !== 0 || range.s.c !== 0 || range.e.r > 5000 || range.e.c >= 64) {
    throw new Error('Start at A1 and use up to 5,000 rows and 64 columns.');
  }
  const rows: string[][] = [];
  let chars = 0;
  for (let r = 0; r <= range.e.r; r++) {
    const cells = [];
    for (let c = 0; c <= range.e.c; c++) {
      const address = XLSX.utils.encode_cell({ r, c });
      const cell = sheet[address];
      if (cell && (cell.f || cell.F || cell.l || (!['s', 'z'].includes(cell.t) && !(cell.t === 'n' && numericMeasure(rows[0]?.[c] ?? '', String(cell.v)))))) {
        throw new Error('Enter ' + address + ' as plain text to preserve the exact value.');
      }
      const value = String(cell?.v ?? '');
      chars += value.length + 3;
      if (chars > maxBytes || value.length > 32767) throw new Error('Worksheet is too large.');
      cells.push(value);
    }
    rows.push(cells);
  }
  return rows;
}

export function writeWorkbook(rows: string[][]) {
  const book = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(rows.map((row, index) =>
    row.map((value, col) => index && numericMeasure(rows[0]?.[col] ?? '', value) ? Number(value) : value)));
  sheet['!cols'] = (rows[0] ?? []).map(() => ({ wch: 22 }));
  XLSX.utils.book_append_sheet(book, sheet, 'Records');
  return XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}
