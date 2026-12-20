import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';

interface SystemSettings {
  defaultCurrency: string;
  fromEmail: string;
  businessHoursStart: string; // "HH:MM"
  businessHoursEnd: string; // "HH:MM"
  businessTimezone: string;
  dataRetentionDays: number;
  updatedBy: string;
  updatedAt: string;
}

const DEFAULT_SETTINGS: SystemSettings = {
  defaultCurrency: 'USD',
  fromEmail: 'no-reply@nexus.local',
  businessHoursStart: '09:00',
  businessHoursEnd: '17:00',
  businessTimezone: 'UTC',
  dataRetentionDays: 365,
  updatedBy: 'system',
  updatedAt: new Date(0).toISOString(),
};

const endpoint = (process.env.AUTH_SERVICE_URL || 'http://auth-service:3000') + '/api/v1/tenants/me/workspace';

async function workspace(req: NextRequest) {
  try {
    await requireAdmin(req);
  } catch (err) {
    const status = (err as { status?: number }).status === 401 ? 401 : 403;
    return NextResponse.json({ error: 'Access denied' }, { status });
  }
  let body: string | undefined;
  if (req.method !== 'GET') {
    const payload = await req.json().catch(() => null);
    const input = payload?.settings ?? payload;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return NextResponse.json({ error: 'Invalid settings' }, { status: 400 });
    }
    delete input.updatedBy;
    delete input.updatedAt;
    body = JSON.stringify(input);
  }
  try {
    const res = await fetch(endpoint, {
      method: body ? 'PATCH' : 'GET', body, cache: 'no-store',
      headers: { Authorization: req.headers.get('authorization') ?? '', 'Content-Type': 'application/json' },
    });
    if (!res.ok) return NextResponse.json({ error: 'Workspace settings unavailable' }, { status: res.status });
    const { data } = await res.json();
    return NextResponse.json({ settings: { ...DEFAULT_SETTINGS, revision: 0, ...data } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: 'Workspace service unavailable' }, { status: 503 });
  }
}

export { workspace as GET, workspace as PUT, workspace as POST };
