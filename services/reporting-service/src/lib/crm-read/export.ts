import * as XLSX from 'xlsx';
import { toCsv, worksheet } from '../bi-export.js';
import type { SalesReportSection } from './types.js';

/**
 * CSV and Excel rendering for sales reports.
 *
 * CSV goes through the existing `toCsv`, which prefixes formula-triggering cells
 * so a deal named `=HYPERLINK(...)` cannot become a payload aimed at whoever
 * opens the export. Excel is a real .xlsx workbook with one sheet per section,
 * and money/number columns written as numbers so they sum in Excel.
 */

function safeSheetName(name: string, index: number): string {
  const cleaned = name.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31);
  return cleaned.length > 0 ? cleaned : `Section ${index + 1}`;
}

export function toSalesWorkbook(sections: SalesReportSection[]): Buffer {
  const book = XLSX.utils.book_new();
  sections.forEach((section, index) => {
    const sheet = worksheet(section.columns, section.rows);
    sheet['!cols'] = section.columns.map((c) => ({ wch: Math.min(Math.max(c.label.length + 2, 10), 40) }));
    const stem = safeSheetName(section.title, index);
    let name = stem;
    let number = 1;
    while (book.SheetNames.some(existing => existing.toLowerCase() === name.toLowerCase())) {
      const suffix = ' (' + (++number) + ')';
      name = stem.slice(0, 31 - suffix.length) + suffix;
    }
    XLSX.utils.book_append_sheet(book, sheet, name);
  });
  return XLSX.write(book, { bookType: 'xlsx', type: 'buffer' }) as Buffer;
}

export function toSalesCsv(section: SalesReportSection): string {
  return toCsv(section.columns, section.rows);
}
