export const targets = {
  contacts: ['firstName', 'lastName', 'email', 'phone', 'accountId'],
  accounts: ['name', 'website', 'industry', 'phone'],
};
export type EntityType = keyof typeof targets;
export type ImportJob = {
  status: 'PENDING' | 'PROCESSING' | 'FAILED' | 'COMPLETED';
  totalRows: number;
  imported: number;
  failed: number;
  errors: { row: number; error: string }[];
};

export function mappingError(entity: EntityType, fields: string[]) {
  const names = fields.filter(Boolean);
  const required = entity === 'contacts' ? ['lastName', 'firstName', 'accountId'] : ['name'];
  if (names.some(field => !targets[entity].includes(field))) return 'Unsupported destination field.';
  const missing = required.filter(field => !names.includes(field));
  if (missing.length) return 'Map ' + missing.join(', ') + ' to continue.';
  if (new Set(names).size !== names.length) return 'Choose each destination field only once.';
  return '';
}

export function suggestTarget(entity: EntityType, header: string) {
  const key = header.toLowerCase().replace(/[\s_-]/g, '');
  const exact = targets[entity].find(name => name.toLowerCase() === key);
  if (exact) return exact;
  if (entity === 'accounts' && ['company', 'companyname', 'account', 'accountname'].includes(key)) return 'name';
  return '';
}

// Match the data service's logical row numbers even with quoted newlines.
export function readCsv(input: string) {
  const text = input.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let inQuotes = false;
  let field = '';
  let row: string[] = [];
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (inQuotes && text[i + 1] === '"') {
        field += '"';
        i++;
      } else inQuotes = !inQuotes;
    } else if (i === text.length || (!inQuotes && (char === ',' || char === '\r' || char === '\n'))) {
      row.push(field.trim());
      field = '';
      if (char === ',') continue;
      if (char === '\r' && text[i + 1] === '\n') i++;
      if (row.length > 1 || row[0]) rows.push(row);
      row = [];
    } else field += char;
  }
  if (inQuotes) throw new Error('An entry has an unclosed quote.');
  const headers = rows.shift() ?? [];
  if (!rows.length) throw new Error('Choose a CSV with headers and at least one data row.');
  if (headers.some(h => !h) || new Set(headers).size !== headers.length) {
    throw new Error('Every column must have a unique, non-empty header.');
  }
  const mismatch = rows.findIndex(cells => cells.length !== headers.length);
  if (mismatch >= 0) throw new Error('Column count differs from the header at row ' + (mismatch + 2) + '.');
  return { headers, rows };
}

export function importState(job: ImportJob) {
  if (job.status === 'FAILED' || (job.status === 'COMPLETED' && !job.imported)) return 'failed';
  if (job.status !== 'COMPLETED') return 'running';
  return job.failed || job.imported !== job.totalRows ? 'partial' : 'complete';
}

export function rejectedCsv(file: ReturnType<typeof readCsv>, job: ImportJob) {
  const indices = new Set(job.errors.map(e => e.row - 2));
  const rejected = file.rows.filter((_, i) => indices.has(i));
  if (rejected.length !== job.failed || !rejected.length) return null;
  return [file.headers, ...rejected].map(row => row.map(cell => {
    const safe = /^[=+@-]/.test(cell) ? "'" + cell : cell;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
}
