import { readImportCsv as readCsv } from '@nexus/validation';
export { readCsv };

const activityFields = ['subject', 'accountId', 'dueDate', 'priority', 'description'];
export const targets = {
  tasks: activityFields,
  activities: ['type', ...activityFields],
  leads: ['firstName', 'lastName', 'email', 'phone', 'company', 'jobTitle'],
  contacts: ['firstName', 'lastName', 'email', 'phone', 'accountId'],
  deals: ['name', 'accountId', 'amount', 'currency', 'expectedCloseDate', 'pipelineId', 'stageId'],
  accounts: ['name', 'website', 'industry', 'phone','email','legalName','tradeName','subIndustry','country','city','address','zipCode','currency','annualRevenue','employeeCount','description'],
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
  if (entity === 'deals' && names.includes('pipelineId') !== names.includes('stageId')) return 'Map both pipelineId and stageId, or skip both.';
  const required = entity === 'tasks' ? ['subject', 'accountId']
    : entity === 'activities' ? ['type', 'subject', 'accountId']
    : entity === 'leads' ? ['firstName', 'lastName'] : entity === 'deals' ? ['name', 'accountId', 'amount', 'currency'] : entity === 'contacts' ? ['lastName', 'firstName', 'accountId'] : ['name'];
  if (names.some(field => field !== 'externalId' && !targets[entity].includes(field) && !(entity==='leads' && /^customFields\.[a-z][a-z0-9_]{0,63}$/i.test(field)))) return 'Unsupported destination field.';
  const missing = required.filter(field => !names.includes(field));
  if (missing.length) return 'Map ' + missing.join(', ') + ' to continue.';
  if (new Set(names).size !== names.length) return 'Choose each destination field only once.';
  return '';
}

export function suggestTarget(entity: EntityType, header: string) {
  const key = header.toLowerCase().replace(/[\s_-]/g, '');
  if (key === 'externalid') return 'externalId';
  const exact = targets[entity].find(name => name.toLowerCase() === key);
  if (exact) return exact;
  if (entity === 'deals') {
    if (['opportunity', 'opportunityname', 'deal', 'dealname'].includes(key)) return 'name';
    if (['value', 'dealvalue', 'contractvalue'].includes(key)) return 'amount';
    if (['closedate', 'expectedclose'].includes(key)) return 'expectedCloseDate';
  }
  if (entity === 'accounts' && ['company', 'companyname', 'account', 'accountname'].includes(key)) return 'name';
  return '';
}

export function importState(job: ImportJob) {
  if (job.status === 'FAILED' || (job.status === 'COMPLETED' && !job.imported)) return 'failed';
  if (job.status !== 'COMPLETED') return 'running';
  return job.failed || job.imported !== job.totalRows ? 'partial' : 'complete';
}

// The job sees a compacted CSV after duplicate decisions. Map its one-based
// data lines (header on line 1) back to the original worksheet for display.
export function selectedImportRows(file: ReturnType<typeof readCsv>, blocked: Set<number>) {
  const lines: number[] = [];
  const rows = file.rows.filter((_, index) => {
    if (blocked.has(index + 2)) return false;
    lines.push(index + 2);
    return true;
  });
  return { headers: file.headers, rows, sourceLine: (line: number) => lines[line - 2] ?? line };
}

// Excluded preview errors and service errors use different line numbers.
// Merge them once for both the result screen and the repair file.
export function reconcileImport(
  job: ImportJob, pending: ReturnType<typeof selectedImportRows>, invalid: ImportJob['errors'],
): ImportJob {
  return {
    ...job, totalRows: job.totalRows + invalid.length, failed: job.failed + invalid.length,
    errors: [...invalid, ...job.errors.map(item => ({ ...item, row: pending.sourceLine(item.row) }))]
      .sort((a, b) => a.row - b.row),
  };
}

export function rejectedCsv(file: ReturnType<typeof readCsv> & { sourceLine?: (row: number) => number }, job: ImportJob) {
  const reasons = new Map(job.errors.map(e => [e.row, e.error]));
  const rejected = file.rows.flatMap((row, index) => {
    const line = index + 2;
    if (!reasons.has(line)) return [];
    return [[...row, String(file.sourceLine?.(line) ?? line), reasons.get(line) || 'Invalid row']];
  });
  if (rejected.length !== job.failed || !rejected.length) return null;
  const unique = (name: string) => {
    while (file.headers.includes(name)) name = 'Import ' + name;
    return name;
  };
  return spreadsheetCsv([[...file.headers, unique('Row number'), unique('Error')], ...rejected]);
}

function spreadsheetCsv(rows: string[][]) {
  return rows.map(row => row.map(cell => {
    const safe = /^\s*[=+@-]/.test(cell) ? "'" + cell : cell;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n');
}


/** Keep the exported file spreadsheet-safe. Undo only the protective quote on a
 * mapped international phone before preview and upload, never on formulas. */
export function restorePhones(file: ReturnType<typeof readCsv>, fields: string[]) {
  const phone = fields.indexOf('phone');
  if (phone < 0) return file;
  let changed = false;
  const rows = file.rows.map(row => {
    const value = row[phone] ?? '';
    if (!/^'\+[0-9][0-9 ().-]*$/.test(value)) return row;
    changed = true;
    const copy = [...row];
    copy[phone] = value.slice(1);
    return copy;
  });
  return changed ? { headers: file.headers, rows } : file;
}

// For transport to the import API only. Downloaded files use spreadsheetCsv.
export function uploadCsv(file: ReturnType<typeof readCsv>) {
  return [file.headers, ...file.rows].map(row => row.map(cell =>
    '"' + cell.replaceAll('"', '""') + '"'
  ).join(',')).join('\r\n');
}

export type AccountRef = { id: string; name?: string | null; website?: string | null };

export async function accountDirectory(
  fetchPage: (page: number) => Promise<{ data: AccountRef[]; totalPages: number }>
) {
  const companies = new Map<string, string[]>();
  for (let page = 1; ; page++) {
    const result = await fetchPage(page);
    if (!Array.isArray(result?.data) || !Number.isInteger(result.totalPages)) {
      throw new Error('Could not load the full company list. Try again.');
    }
    for (const company of result.data) {
      if (company.id) companies.set(company.id, [company.name ?? '', company.website ?? '', company.id]);
    }
    if (page >= result.totalPages) break;
    if (!result.data.length) throw new Error('Company list changed. Try again.');
  }
  if (!companies.size) throw new Error('No companies found. Import accounts first or check your access.');
  return spreadsheetCsv([['Company', 'Website', 'accountId'], ...companies.values()]);
}

export const starters = [
  { label: 'B2B SaaS', deal: 'Annual platform subscription', account: 'Northwind Software', industry: 'Technology', amount: '24000.00' },
  { label: 'Industrial / Distribution', deal: 'Warehouse equipment order', account: 'Atlas Distribution', industry: 'Manufacturing', amount: '87500.00' },
  { label: 'Professional Services', deal: 'Advisory engagement', account: 'Cedar Advisory', industry: 'Consulting', amount: '12000.00' },
];

export function starterCsv(entity: EntityType, example: typeof starters[number]) {
  const accountId = 'REPLACE_WITH_ACCOUNT_ID';
  const template = (headers: string[], row: string[]) => spreadsheetCsv([
    [...headers, 'externalId'], [...row, 'REPLACE_WITH_EXTERNAL_ID'],
  ]);
  if (entity === 'tasks' || entity === 'activities') {
    const exampleRow = ['Review ' + example.deal, accountId, '2027-12-01', 'NORMAL', 'Confirm next steps'];
    return template(targets[entity], entity === 'tasks' ? exampleRow : ['CALL', ...exampleRow]);
  }
  if (entity === 'leads') return template(targets.leads, ['Alex', 'Morgan', 'buyer@example.test', '0012345678', example.account, 'Buyer']);
  if (entity === 'accounts') return template(['name', 'industry', 'website'], [example.account, example.industry, 'https://example.test']);
  if (entity === 'contacts') return template(
    ['firstName', 'lastName', 'email', 'accountId'], ['Alex', example.industry, 'buyer@example.test', accountId],
  );
  return template(
    ['name', 'accountId', 'amount', 'currency', 'expectedCloseDate'],
    [example.deal, accountId, example.amount, 'USD', '2027-12-01'],
  );
}
