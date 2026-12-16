import { NextRequest, NextResponse } from 'next/server';

import { mappingError } from '@/lib/migration';

const DATA_SERVICE = process.env.DATA_SERVICE_URL || 'http://localhost:3015';

export async function POST(req: NextRequest) {
  const tenantId = req.headers.get('x-tenant-id') || 'default';
  const formData = await req.formData();
  const file = formData.get('file');
  const entity = formData.get('entityType') ?? 'contacts';
  const bad = (error: string) => NextResponse.json({ error }, { status: 400 });
  if (entity !== 'contacts' && entity !== 'accounts') return bad('Choose contacts or accounts.');
  if (!file || typeof file === 'string' || !file.size) return bad('A non-empty file is required.');
  let mapping: Record<string, string>;
  try {
    const raw = JSON.parse(String(formData.get('mapping') ?? formData.get('mappings')));
    if (!raw || typeof raw !== 'object') return bad('Field mapping is required.');
    mapping = Array.isArray(raw)
      ? Object.fromEntries(raw.map(({ sourceField, nexusField }) => [sourceField, nexusField]))
      : raw;
  } catch {
    return bad('Invalid field mapping.');
  }
  const error = mappingError(entity, Object.values(mapping));
  if (error || Object.values(mapping).some(field => !field)) return bad(error || 'Invalid destination field.');
  const buffer = Buffer.from(await file.arrayBuffer());
  const csvBase64 = buffer.toString('base64');

  const res = await fetch(`${DATA_SERVICE}/api/v1/import/${entity}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId, authorization: req.headers.get('authorization') ?? '' },
    body: JSON.stringify({
      fileName: file.name,
      csvBase64,
      fieldMap: mapping,
    }),
  });

  const data = await res.json().catch(() => null);
  const jobId = data?.data?.id as string | undefined;
  if (!res.ok || !jobId) {
    const reason = data?.error?.message || (typeof data?.error === 'string' && data.error);
    return NextResponse.json({ error: reason || 'The import could not be confirmed.' }, { status: res.ok ? 502 : res.status });
  }
  return NextResponse.json({ jobId, data }, { status: res.status });
}
