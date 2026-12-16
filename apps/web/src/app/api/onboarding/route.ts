import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { serviceApiBase } from '@/lib/server/service-url';

const steps = z.object({
  profile: z.boolean(), pipeline: z.boolean(), team: z.boolean(), import: z.boolean(), done: z.boolean(),
}).partial().strict();
const progress = z.object({ completed: z.boolean(), steps, updatedAt: z.string().datetime() });
const result = z.object({
  success: z.literal(true),
  data: progress.extend({
    tenantId: z.string().min(1), canManage: z.boolean(), initialized: z.boolean(),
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

async function proxy(req: NextRequest, patch?: { completed?: boolean; steps?: z.infer<typeof steps> }) {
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
    if (!patch && state.canManage && !state.initialized) {
      const legacy = await legacyProgress(state.tenantId);
      if (legacy) {
        state = await send(legacy, true);
        if (state instanceof NextResponse) return state;
      }
    }
    const { completed, steps, updatedAt, canManage } = state;
    return NextResponse.json({ completed, steps, updatedAt, canManage }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return error(503, 'Could not access workspace setup. Try again.');
  }
}

export async function GET(req: NextRequest) {
  return proxy(req);
}

export async function PUT(req: NextRequest) {
  const body = z.object({ completed: z.boolean().optional(), steps: steps.optional() }).strict()
    .safeParse(await req.json().catch(() => null));
  if (!body.success) return error(400, 'Invalid setup progress.');
  return proxy(req, body.data);
}
