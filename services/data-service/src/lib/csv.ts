import { readImportCsv } from '@nexus/validation';
export { scanCsv as parseCsvRows } from '@nexus/validation';

export function parseCsv(input: string) {
  const { headers, rows } = readImportCsv(input);
  return { headers, rows: rows.map(cells => Object.fromEntries(headers.map((key, i) => [key, cells[i]!]))) };
}

/**
 * Neutralize CSV formula/injection payloads. Spreadsheet applications (Excel,
 * LibreOffice, Google Sheets) treat a cell whose first character is one of
 * `= + - @`, tab (\t), or CR (\r) as a formula. A malicious value like
 * `=CMD|'/c calc'!A1` would then execute on open. Prefixing such values with a
 * single quote forces the cell to be interpreted as literal text (OWASP CSV
 * Injection). Applied before RFC-4180 quoting so the guard survives quoting.
 */
function neutralizeCsvFormula(str: string): string {
  if (str.length > 0 && /^(?:[\t\r\n]|\s*[=+\-@])/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Escape a single CSV cell value. Neutralizes formula-injection payloads, then
 * wraps in double quotes and doubles any embedded quotes when the value
 * contains a comma, quote, or line break.
 */
export function escapeCsvValue(value: unknown): string {
  const raw =
    value === null || value === undefined
      ? ''
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);

  const str = neutralizeCsvFormula(raw);

  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serialize an array of records to CSV text with a header row.
 *
 * @param records Row objects to serialize.
 * @param columns Column order / selection. If omitted, the union of keys
 *   across all records (in first-seen order) is used.
 */
export function serializeCsv(
  records: Array<Record<string, unknown>>,
  columns?: string[]
): string {
  let cols = columns;
  if (!cols || cols.length === 0) {
    const seen = new Set<string>();
    for (const record of records) {
      for (const key of Object.keys(record)) seen.add(key);
    }
    cols = Array.from(seen);
  }

  const lines: string[] = [];
  lines.push(cols.map((c) => escapeCsvValue(c)).join(','));
  for (const record of records) {
    lines.push(cols.map((c) => escapeCsvValue(record[c])).join(','));
  }
  return lines.join('\r\n');
}
