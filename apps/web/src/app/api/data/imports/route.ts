import { NextRequest, NextResponse } from 'next/server';
import { putImportJob } from '@/lib/server/import-jobs';

import { serviceApiBase } from '@/lib/server/service-url';
import { mappingError, readCsv } from '@/lib/migration';

const DATA_SERVICE = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://localhost:3015');
const CRM_SERVICE = serviceApiBase(process.env.CRM_SERVICE_URL, 'http://localhost:3001');

/** Modules this route writes itself, through crm-service. */
const CRM_MODULES = new Set(['contacts', 'accounts', 'deals', 'leads']);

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
      const parsed = JSON.parse(mappings) as Array<{ sourceField?: string; csvColumn?: string; nexusField?: string }>;
      return parsed.reduce<Record<string, string>>((acc, entry) => {
        const column = entry?.sourceField ?? entry?.csvColumn;
        if (column && entry?.nexusField) acc[column] = entry.nexusField;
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
  if (Number(req.headers.get('content-length')) > 5_200_000) {
    return NextResponse.json({ error: 'Maximum upload size is 5 MB.' }, { status: 413 });
  }
  const formData = await req.formData();
  const file = formData.get('file');
  const moduleField = formData.get('module') ?? formData.get('entityType');
  const targetModule = typeof moduleField === 'string' && moduleField ? moduleField : 'contacts';

  if (!file || typeof file === 'string' || !file.size) {
    return NextResponse.json({ error: 'file is required' }, { status: 400 });
  }

  if (file.size > 5_000_000) return NextResponse.json({ error: 'Maximum file size is 5 MB.' }, { status: 413 });
  const mapping = readMapping(formData);
  // Explicit, mapped wizard jobs run asynchronously and post validated records
  // to CRM. All contacts use this path, including legacy module forms.
  const wizard = targetModule === 'tasks' || targetModule === 'activities' || targetModule === 'leads' || targetModule === 'contacts' || formData.has('entityType') && !formData.has('module') &&
    (targetModule === 'accounts' || targetModule === 'contacts' || targetModule === 'deals');
  const preview = wizard && formData.get('preview') === 'true';
  if (wizard) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      return NextResponse.json({ error: 'Invalid mapping.' }, { status: 400 });
    }
    const fields = Object.values(mapping);
    const error = mappingError(targetModule, fields);
    if (error || fields.some(field => !field)) {
      return NextResponse.json({ error: error || 'Invalid destination field.' }, { status: 400 });
    }
  }
  let reviews: unknown;
  const approved = formData.get('reviews');
  if (wizard && !preview && typeof approved === 'string') {
    try { reviews = JSON.parse(approved); } catch { return NextResponse.json({ error: 'Invalid review' }, { status: 400 }); }
  }
  const buffer = Buffer.from(await file.arrayBuffer());

  if (wizard || !CRM_MODULES.has(targetModule)) {
    // Everything else keeps using the data-service job engine.
    const res = await fetch(`${DATA_SERVICE}/${wizard ? 'import/crm' : 'import'}/${encodeURIComponent(targetModule)}${preview ? '/preview' : ''}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': tenantId,
        authorization,
      },
      body: JSON.stringify({
        fileName: file.name,
        csvBase64: buffer.toString('base64'),
        fieldMap: mapping, reviews,
      }),
    });
    const data = await res.json().catch(() => null);
    if (preview && res.ok && Array.isArray(data?.data?.duplicates)) return NextResponse.json(data);
    const jobId = data?.data?.id as string | undefined;
    if (!res.ok || !jobId) {
      const reason = data?.error?.message || (typeof data?.error === 'string' && data.error);
      return NextResponse.json({ error: reason || 'The import could not be confirmed.' }, { status: res.ok ? 502 : res.status });
    }
    return NextResponse.json({ jobId, data }, { status: res.status });
  }

  // CRM modules: write the rows now, through crm-service, so a failure is a
  // failure and not a published event nobody consumes.
  let parsedRows: Record<string, string>[];
  try {
    const parsed = readCsv(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
    parsedRows = parsed.rows.map(cells => Object.fromEntries(parsed.headers.map((key, i) => [key, cells[i]!])));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid CSV' }, { status: 400 });
  }
  const rows = parsedRows.map((raw) => {
    const mapped: Record<string, string> = Object.create(null);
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
      ? await fetch(`${CRM_SERVICE}/deals/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization },
          body: JSON.stringify({ rows }),
        })
      : await fetch(`${CRM_SERVICE}/${targetModule}/bulk`, {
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
