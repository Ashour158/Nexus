import { NextRequest, NextResponse } from 'next/server';
import { DEV_PREVIEW_ENABLED, apiError, apiSuccess, getDevPreviewState } from '@/lib/server/dev-preview-data';

export async function PATCH(request: NextRequest, {params}: {params: Promise<{id: string}>}) {
  const {id} = await params;
  const auth = request.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json(apiError('Unauthorized'), {status: 401});
  const version = request.headers.get('if-match');
  const body = await request.json().catch(() => null);
  if (DEV_PREVIEW_ENABLED) {
    const row = getDevPreviewState().activities.find(a => a.id === id);
    if (!row) return NextResponse.json(apiError('Activity not found'), {status: 404});
    if (['COMPLETED', 'CANCELLED'].includes(row.status))
      return NextResponse.json(apiError('Activity is closed'), {status: 409});
    if (typeof body?.dueDate !== 'string') return NextResponse.json(apiError('Missing date'), {status: 422});
    if (row.dueDate === body.dueDate) return NextResponse.json(apiSuccess(row));
    if (version && version !== '"' + row.updatedAt + '"') return NextResponse.json(apiError('Refresh activity'), {status: 412});
    if (!(Date.parse(body.dueDate) > Date.now())) return NextResponse.json(apiError('Invalid date'), {status: 422});
    row.dueDate = body.dueDate;
    row.updatedAt = new Date().toISOString();
    return NextResponse.json(apiSuccess(row));
  }
  const base = process.env.CRM_SERVICE_URL || 'http://localhost:3001';
  const response = await fetch(base + '/api/v1/activities/' + encodeURIComponent(id) + '/reschedule', {
    method: 'PATCH', body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json', Authorization: auth ?? '',
      'x-tenant-id': request.headers.get('x-tenant-id') ?? '',
      ...(version ? {'If-Match':version} : {}),
    },
  });
  return NextResponse.json(await response.json(), {status: response.status});
}
