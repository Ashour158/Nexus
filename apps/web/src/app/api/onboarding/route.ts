import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';

// Scope both setup and activation to a verified profile. Client headers never select a workspace.
async function actor(req: NextRequest) {
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return null;
  const base = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://localhost:3000');
  const response = await fetch(base + '/profile/me', { headers: { authorization }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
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
      headers: { authorization: user.authorization }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000),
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

const steps = z.object({
  profile: z.boolean(), pipeline: z.boolean(), team: z.boolean(), import: z.boolean(), done: z.boolean(),
}).partial().strict();
const progress = z.object({ completed: z.boolean(), steps, updatedAt: z.string().datetime() });
const result = z.object({
  success: z.literal(true),
  data: progress.extend({
    dismissed: z.boolean().optional(),
    tenantId: z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/), canManage: z.boolean(), initialized: z.boolean(),
  }),
});

function error(status: number, message: string) {
  return NextResponse.json({ error: message }, { status });
}

// Legacy files are read only once, for a verified administrator whose workspace
// has no database state. Never migrate the previous shared fallback file.
async function legacyProgress(tenant: string) {
  if (tenant.toLowerCase() === 'default' || !/^[a-z0-9_-][a-z0-9._-]{0,127}$/.test(tenant)) return null;
  try {
    const raw = await readFile(path.join(process.cwd(), 'data', 'onboarding', tenant + '.json'), 'utf8');
    const old = progress.strict().parse(JSON.parse(raw));
    return { steps: old.steps, completed: old.completed };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function proxy(req: NextRequest, patch?: { dismiss?: boolean; completed?: boolean; steps?: z.infer<typeof steps> }) {
  const authorization = req.headers.get('authorization');
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) return error(401, 'Sign in to access setup.');
  const tenant = req.headers.get('x-tenant-id');
  const endpoint = serviceApiBase(process.env.AUTH_SERVICE_URL, 'http://localhost:3000') + '/tenants/me/onboarding';
  const headers = { authorization, 'Content-Type': 'application/json', ...(tenant ? { 'x-tenant-id': tenant } : {}) };
  async function send(body?: typeof patch, seed = false) {
    const response = await fetch(endpoint + (seed ? '?seed=1' : ''), {
      method: body ? 'PATCH' : 'GET', headers, cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(8000), body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 401) return error(401, 'Sign in to access setup.');
    if (response.status === 403) return error(403, 'You do not have permission to update workspace setup.');
    if (response.status === 409) return error(409, 'Your workspace changed. Sign in again.');
    if (!response.ok) return error(response.status >= 400 ? response.status : 502, 'Could not access workspace setup.');
    const parsed = result.safeParse(await response.json());
    if (!parsed.success || (tenant && parsed.data.data.tenantId !== tenant)) {
      return error(502, 'Could not verify workspace progress.');
    }
    return parsed.data.data;
  }

  try {
    let state = await send(patch);
    if (state instanceof NextResponse) return state;
    if (!patch && state.canManage && !state.initialized && !state.dismissed) {
      const legacy = await legacyProgress(state.tenantId);
      if (legacy) {
        state = await send(legacy, true);
        if (state instanceof NextResponse) return state;
      }
    }
    const { completed, steps, updatedAt, canManage } = state;
    if (!canManage) {
      // Auth allows importers to mark just this step without granting setup access.
      if (patch && (patch.completed !== undefined || patch.steps?.import !== true ||
          Object.keys(patch.steps).length !== 1)) {
        return error(403, 'You do not have permission to update workspace setup.');
      }
      const user = await actor(req);
      if (!user || user.tenant !== state.tenantId) return error(403, 'Could not verify your workspace.');
      return NextResponse.json({
        completed: true, steps: {}, updatedAt, canManage, personal: await personal(user),
      }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({ completed, steps, updatedAt, canManage, dismissed: state.dismissed, cohorts: await cohorts(state.tenantId) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return error(503, 'Could not access workspace setup. Try again.');
  }
}

export async function GET(req: NextRequest) {
  return proxy(req);
}

export async function PUT(req: NextRequest) {
  const body = z.object({ dismiss: z.literal(true).optional(), completed: z.boolean().optional(), steps: steps.optional() }).strict()
    .safeParse(await req.json().catch(() => null));
  if (!body.success) return error(400, 'Invalid setup progress.');
  return proxy(req, body.data);
}
