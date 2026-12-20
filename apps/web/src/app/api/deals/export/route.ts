import { serviceApiBase } from '@/lib/server/service-url';
import { NextRequest, NextResponse } from 'next/server';
import {
  DEV_PREVIEW_ENABLED,
  getDevPreviewState,
} from '@/lib/server/dev-preview-data';

const DATA_URL = serviceApiBase(process.env.DATA_SERVICE_URL, 'http://localhost:3015');

const DEAL_EXPORT_FIELDS = [
  'id',
  'code',
  'name',
  'accountId',
  'accountName',
  'ownerId',
  'pipelineId',
  'stageId',
  'amount',
  'currency',
  'probability',
  'status',
  'forecastCategory',
  'expectedCloseDate',
  'createdAt',
  'updatedAt',
];

function csvCell(value: unknown) {
  if (value === null || value === undefined) return '';
  const raw = Array.isArray(value) ? value.join('|') : String(value);
  const text = /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export async function GET(req: NextRequest) {
  if (!DEV_PREVIEW_ENABLED) {
    const auth = req.headers.get('authorization');
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const res = await fetch(DATA_URL + '/export/deals', {
      method: 'POST', redirect: 'error',
      headers: { Authorization: auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filters: Object.fromEntries(req.nextUrl.searchParams), format: 'csv' }),
    });
    if (!res.ok) return NextResponse.json({ error: 'Export unavailable' }, { status: res.status });
    return new NextResponse(res.body, {
      status: res.status,
      headers: {
        'Cache-Control': 'private, no-store',
        'Content-Type': res.headers.get('content-type') ?? 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="deals-export.csv"',
      },
    });
  }

  const rows = getDevPreviewState().deals;
  const csv = [
    DEAL_EXPORT_FIELDS.join(','),
    ...rows.map((row) => DEAL_EXPORT_FIELDS.map((field) => csvCell(row[field])).join(',')),
  ].join('\n');

  return new NextResponse(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="deals-export.csv"',
    },
  });
}
