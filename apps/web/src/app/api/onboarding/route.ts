import { NextRequest, NextResponse } from 'next/server';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { serviceApiBase } from '@/lib/server/service-url';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';

// Scope both setup and activation to a verified profile. Client headers never select a workspace.
async function actor(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;
  const base = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://localhost:3000');
  const response = await fetch(base + '/profile/me', { headers: { authorization }, cache: 'no-store' });
  if (!response.ok) return null;
  const { data } = await response.json();
  if (!data?.id || !/^[a-zA-Z0-9_-]{1,128}$/.test(data.tenantId ?? '') || data.isActive === false) return null;
  const roles: string[] = (data.userRoles ?? []).map((row: { role: { name: string } }) => row.role.name.toUpperCase());
  return { tenant: data.tenantId as string, id: data.id as string, authorization,
    role: roles.slice().sort()[0] ?? 'MEMBER',
    admin: roles.some(r => ['ADMIN','SUPER_ADMIN','SUPERADMIN'].includes(r)) };
}

type Actor = NonNullable<Awaited<ReturnType<typeof actor>>>;

async function personal(user: Actor) {
  const root = path.join(process.cwd(), 'data', 'activation', user.tenant);
  const key = createHash('sha256').update(user.id).digest('hex');
  const file = path.join(root, key + '.json');
  await mkdir(root, { recursive: true });
  const initial = { role: user.role, firstSeen: new Date().toISOString(), activatedAt: null as string | null };
  try {
    await writeFile(file, JSON.stringify(initial), { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const progress: typeof initial = JSON.parse(await readFile(file, 'utf8'));
  let available = true;
  if (!progress.activatedAt) {
    const base = serviceApiBase(process.env.CRM_SERVICE_URL, 'http://localhost:3001');
    const query = new URLSearchParams({ ownerId: user.id, status: 'COMPLETED', limit: '1' });
    const response = await fetch(base + '/activities?' + query, {
      headers: { authorization: user.authorization }, cache: 'no-store',
    }).catch(() => null);
    available = !!response?.ok;
    const activity = response?.ok ? (await response.json()).data?.data?.[0] : undefined;
    if (activity?.ownerId === user.id && activity.status === 'COMPLETED') {
      progress.activatedAt = new Date().toISOString();
      await writeFile(file, JSON.stringify(progress));
    }
  }
  return { ...progress, available };
}

async function cohorts(tenant: string) {
  const root = path.join(process.cwd(), 'data', 'activation', tenant);
  const results = new Map<string, { role: string; month: string; started: number; activated: number }>();
  for (const name of await readdir(root).catch(() => [])) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const { role, firstSeen, activatedAt } = JSON.parse(await readFile(path.join(root, name), 'utf8'));
    const month = firstSeen.slice(0, 7);
    const key = month + '/' + role;
    const row = results.get(key) ?? { role, month, started: 0, activated: 0 };
    row.started++;
    if (activatedAt) row.activated++;
    results.set(key, row);
  }
  return [...results.values()];
}

interface OnboardingState {
  completed: boolean;
  /** Per-step completion, keyed by wizard step id. */
  steps: Record<string, boolean>;
  updatedAt: string;
}

const DEFAULT_STATE: OnboardingState = {
  completed: false,
  steps: {},
  updatedAt: new Date(0).toISOString(),
};

function stateFile(tenant: string): string {
  return path.join(process.cwd(), 'data', 'onboarding', `${tenant}.json`);
}

async function readState(tenant: string): Promise<OnboardingState> {
  try {
    const raw = await readFile(stateFile(tenant), 'utf8');
    const parsed = JSON.parse(raw) as Partial<OnboardingState>;
    return {
      completed: Boolean(parsed.completed),
      steps: parsed.steps && typeof parsed.steps === 'object' ? (parsed.steps as Record<string, boolean>) : {},
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : DEFAULT_STATE.updatedAt,
    };
  } catch {
    return { ...DEFAULT_STATE, steps: {} };
  }
}

export async function GET(req: NextRequest) {
  const user = await actor(req);
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!user.admin) {
    return NextResponse.json({ ...DEFAULT_STATE, completed: true, personal: await personal(user) }, { headers: { 'Cache-Control': 'no-store' } });
  }
  const state = await readState(user.tenant);
  return NextResponse.json({ ...state, cohorts: await cohorts(user.tenant) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PUT(req: NextRequest) {
  const user = await actor(req);
  if (!user?.admin) return NextResponse.json({ error: 'Workspace administrator required' }, { status: 403 });
  const tenant = user.tenant;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const current = await readState(tenant);

  const stepsPatch =
    body.steps && typeof body.steps === 'object'
      ? Object.fromEntries(
          Object.entries(body.steps as Record<string, unknown>).map(([k, v]) => [k, Boolean(v)])
        )
      : {};

  const next: OnboardingState = {
    completed: typeof body.completed === 'boolean' ? body.completed : current.completed,
    steps: { ...current.steps, ...stepsPatch },
    updatedAt: new Date().toISOString(),
  };

  try {
    await mkdir(path.dirname(stateFile(tenant)), { recursive: true });
    await writeFile(stateFile(tenant), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    return NextResponse.json({ error: 'Failed to persist onboarding state' }, { status: 500 });
  }
  return NextResponse.json(next);
}
