import * as XLSX from 'xlsx';
import { toCsv } from '../bi-export.js';
import type { SalesReportSection } from './types.js';

/**
 * CSV and Excel rendering for sales reports.
 *
 * CSV goes through the existing `toCsv`, which prefixes formula-triggering cells
 * so a deal named `=HYPERLINK(...)` cannot become a payload aimed at whoever
 * opens the export. Excel is a real .xlsx workbook with one sheet per section,
 * and money/number columns written as numbers so they sum in Excel.
 */

function sheetRows(section: SalesReportSection): unknown[][] {
  const numeric = new Set(
    section.columns.filter((c) => c.type === 'number' || c.type === 'money').map((c) => c.key)
  );
  const rows: unknown[][] = [section.columns.map((c) => c.label)];
  for (const row of section.rows) {
    rows.push(
      section.columns.map((c) => {
        const value = row[c.key];
        if (value === null || value === undefined) return '';
        if (numeric.has(c.key)) {
          const n = Number(value);
          return Number.isFinite(n) ? n : value;
        }
        return value;
      })
    );
  }
  return rows;
}

function safeSheetName(name: string, index: number): string {
  const cleaned = name.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31);
  return cleaned.length > 0 ? cleaned : `Section ${index + 1}`;
}

export function toSalesWorkbook(sections: SalesReportSection[]): Buffer {
  const book = XLSX.utils.book_new();
  sections.forEach((section, index) => {
    const sheet = XLSX.utils.aoa_to_sheet(sheetRows(section));
    sheet['!cols'] = section.columns.map((c) => ({ wch: Math.min(Math.max(c.label.length + 2, 10), 40) }));
    XLSX.utils.book_append_sheet(book, sheet, safeSheetName(section.title, index));
  });
  return XLSX.write(book, { bookType: 'xlsx', type: 'buffer' }) as Buffer;
}

export function toSalesCsv(section: SalesReportSection): string {
  return toCsv(section.columns, section.rows);
}
