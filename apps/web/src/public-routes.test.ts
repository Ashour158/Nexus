import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

describe('Anonymous navigation', () => {
  it('opens only customer-facing paths without a CRM session', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEV_AUTH_BYPASS', 'false');
    try {
      const { middleware } = await import('./middleware');
      const visit = (path: string) => middleware(new NextRequest('https://example.test' + path));
      for (const path of ['/portal/shared', '/book/rep', '/deal-room/sample', '/schedule/rep', '/legal/privacy', '/legal/terms']) {
        expect((await visit(path)).status, path).toBe(200);
      }
      for (const path of ['/settings/portal', '/settings/users', '/portal/a/b', '/dashboard', '/deals']) {
        const redirect = (await visit(path)).headers.get('location');
        expect(redirect, path).toContain('/login?redirect=');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
