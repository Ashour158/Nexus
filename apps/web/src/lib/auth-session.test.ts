import { afterEach, expect, it, vi } from 'vitest';
import { establishSession } from './auth-session';

afterEach(() => { vi.unstubAllGlobals(); });
it('does not mark a session as signed in when the cookie endpoint failed', async () => {
  const set = vi.fn();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: false }, { status: 503 })));
  await expect(establishSession({ accessToken: 'test' }, set)).rejects.toThrow('sign-in session');
  expect(set).not.toHaveBeenCalled();
});
