import { NextRequest, NextResponse } from 'next/server';
import { putImportJob } from '@/lib/server/import-jobs';

const DATA_SERVICE = process.env.DATA_SERVICE_URL || 'http://localhost:3015';
const CRM_SERVICE = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

/** Modules this route writes itself, through crm-service. */
const CRM_MODULES = new Set(['contacts', 'accounts', 'deals']);

/** Parses a CSV body into header-keyed rows, handling quotes and CRLF. */
function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (char === '"' && quoted && next === '"') {
      cell += '"';
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      row.push(cell.trim());
      cell = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  const [headers = [], ...dataRows] = rows;
  return dataRows.map((dataRow) =>
    headers.reduce<Record<string, string>>((record, header, index) => {
      if (header) record[header] = dataRow[index] ?? '';
      return record;
    }, {})
  );
}

function readMapping(formData: FormData): Record<string, string> {
  // The contacts dialog sends `mapping` as {csvColumn: nexusField}; the
  // migration page sends `mappings` as an array of {csvColumn, nexusField}.
  const mapping = formData.get('mapping');
  if (typeof mapping === 'string' && mapping.trim()) {
    try {
      return JSON.parse(mapping) as Record<string, string>;
    } catch {
      return {};
    }
  }
  const mappings = formData.get('mappings');
  if (typeof mappings === 'string' && mappings.trim()) {
    try {
      const parsed = JSON.parse(mappings) as Array<{ csvColumn?: string; nexusField?: string }>;
      return parsed.reduce<Record<string, string>>((acc, entry) => {
        if (entry?.csvColumn && entry?.nexusField) acc[entry.csvColumn] = entry.nexusField;
        return acc;
      }, {});
    } catch {
      return {};
    }
  }
  return {};
}

export async function POST(req: NextRequest) {
  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const authorization = req.headers.get('authorization') ?? '';
  const formData = await req.formData();
  const file = formData.get('file');
  const moduleField = formData.get('module') ?? formData.get('entityType');
  const targetModule = typeof moduleField === 'string' && moduleField ? moduleField : 'contacts';

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'file is required' }, { status: 400 });
  }

  const mapping = readMapping(formData);
  const buffer = Buffer.from(await file.arrayBuffer());

  if (!CRM_MODULES.has(targetModule)) {
    // Everything else keeps using the data-service job engine.
    const res = await fetch(`${DATA_SERVICE}/api/v1/import/${targetModule}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': tenantId,
        authorization,
      },
      body: JSON.stringify({
        fileName: file.name,
        csvBase64: buffer.toString('base64'),
        fieldMap: mapping,
      }),
    });
    const data = await res.json();
    const jobId = data?.data?.id as string | undefined;
    return NextResponse.json({ jobId, data }, { status: res.status });
  }

  // CRM modules: write the rows now, through crm-service, so a failure is a
  // failure and not a published event nobody consumes.
  let text = buffer.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const parsedRows = parseCsv(text);
  const rows = parsedRows.map((raw) => {
    const mapped: Record<string, string> = {};
    if (Object.keys(mapping).length > 0) {
      for (const [csvColumn, nexusField] of Object.entries(mapping)) {
        mapped[nexusField] = raw[csvColumn] ?? '';
      }
    } else {
      Object.assign(mapped, raw);
    }
    return mapped;
  });

  if (rows.length === 0) {
    return NextResponse.json({ error: 'No rows found in the file' }, { status: 400 });
  }

  const startedAt = new Date().toISOString();
  const upstream =
    targetModule === 'deals'
      ? await fetch(`${CRM_SERVICE}/api/v1/deals/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization },
          body: JSON.stringify({ rows }),
        })
      : await fetch(`${CRM_SERVICE}/api/v1/${targetModule}/bulk`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization },
          body: JSON.stringify({ [targetModule]: rows }),
        });

  const result = (await upstream.json().catch(() => ({}))) as {
    count?: number;
    imported?: number;
    errors?: Array<{ row: number; error: string }>;
    error?: unknown;
  };

  const imported = Number(result.imported ?? result.count ?? 0);
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const record = putImportJob({
    id: `crm-import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    module: targetModule,
    status: upstream.ok ? 'COMPLETED' : 'FAILED',
    total: rows.length,
    imported,
    failed: rows.length - imported,
    errors,
    startedAt,
    finishedAt: new Date().toISOString(),
  });

  return NextResponse.json(
    {
      jobId: record.id,
      // Both shapes the two import screens read: `data.imported` for the
      // contacts dialog, the flat counts for the migration page.
      status: record.status,
      totalRows: record.total,
      importedRows: record.imported,
      failedRows: record.failed,
      data: record,
    },
    { status: upstream.ok ? 200 : upstream.status }
  );
}
