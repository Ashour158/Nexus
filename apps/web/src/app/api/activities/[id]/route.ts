import { NextRequest, NextResponse } from 'next/server';
import { UpdateActivitySchema } from '@nexus/validation';
import { DEV_PREVIEW_ENABLED, apiError, apiSuccess, getDevPreviewState } from '@/lib/server/dev-preview-data';

export async function PATCH(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const authorization = req.headers.get('authorization');
  if (!authorization && !DEV_PREVIEW_ENABLED) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return NextResponse.json({ error: 'Invalid activity' }, { status: 400 });
  const version = req.headers.get('if-match');
  const body = await req.json().catch(() => null);
  if (DEV_PREVIEW_ENABLED) {
    const activity = getDevPreviewState().activities.find(row => row.id === id);
    if (!activity) return NextResponse.json(apiError('Activity not found'), { status: 404 });
    if (version && version !== '"' + activity.updatedAt + '"') {
      return NextResponse.json(apiError('Refresh the activity before editing.'), { status: 412 });
    }
    const data = UpdateActivitySchema.safeParse(body);
    if (!data.success) return NextResponse.json(apiError('Invalid activity'), { status: 400 });
    const now = new Date().toISOString();
    if (data.data.customFields?.visitArrival) data.data.customFields.visitStart = now;
    Object.assign(activity, data.data, { updatedAt: now });
    return NextResponse.json(apiSuccess(activity));
  }
  const headers = new Headers({authorization: authorization!, 'content-type':'application/json'});
  for (const key of ['if-match','x-tenant-id','x-request-id']) {
    const value = req.headers.get(key);
    if (value) headers.set(key,value);
  }
  const url = new URL('/api/v1/activities/' + id, process.env.CRM_SERVICE_URL || 'http://localhost:3001');
  const response = await fetch(url, {
    method:'PATCH', headers, body:JSON.stringify(body), redirect:'error', signal:AbortSignal.timeout(10000),
  }).catch(()=>null);
  if (!response) return NextResponse.json({error:{message:'Unable to confirm the update. Reload the activity.'}}, {status:503});
  return NextResponse.json(await response.json().catch(()=>({})), { status: response.status });
}
