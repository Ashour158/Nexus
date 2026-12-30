import { NextRequest, NextResponse } from 'next/server';
import { DEV_PREVIEW_ENABLED, apiError, apiSuccess, createId, getDevPreviewState } from '@/lib/server/dev-preview-data';

const CRM_SERVICE_URL = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

export async function POST(
  req: NextRequest,
  { params: pendingParams }: { params: Promise<{ id: string }> }
) {
  const params = await pendingParams;
  const auth = req.headers.get('authorization');
  if (!auth && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => ({}));

  if (DEV_PREVIEW_ENABLED) {
    const state = getDevPreviewState();
    const activity = state.activities.find((item) => item.id === params.id);
    if (!activity) return NextResponse.json(apiError('Activity not found'), { status: 404 });

    const completedAt = new Date().toISOString();
    if (body.followUp && activity.status !== 'COMPLETED') {
      state.activities.unshift({
        ...activity, id: createId('act'), code: 'ACT-' + (state.activities.length + 1),
        type: 'TASK', status: 'PLANNED', subject: body.followUp.subject, dueDate: body.followUp.dueDate,
        completedAt: null, startDate: null, endDate: null, description: null, outcome: null,
        version: 1, createdAt: completedAt, updatedAt: completedAt,
      });
    }
    activity.status = 'COMPLETED';
    activity.completedAt = completedAt;
    activity.outcome = typeof body.outcome === 'string' ? body.outcome : 'Completed';
    if (body.brief || body.departure) {
      Object.assign(activity,{customFields:{...((activity as {customFields?:object}).customFields??{}),
        ...(body.brief && {completionBrief:body.brief}),
        ...(body.departure && {visitDeparture:body.departure,visitEnd:completedAt}),
      }});
    }
    activity.updatedAt = completedAt;

    return NextResponse.json(apiSuccess(activity));
  }

  const res = await fetch(`${CRM_SERVICE_URL}/api/v1/activities/${params.id}/complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: auth ?? '',
      'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
    },
    body: JSON.stringify(body),
  });

  const data = await res.json().catch(() => ({}));
  return NextResponse.json(data, { status: res.status });
}
