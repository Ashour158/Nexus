import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountCode } from './account-code.js';

const findFirst = vi.fn();
const db = { account: { findFirst } };
const request = vi.fn();
const allocated = (code: string) => Response.json({ success: true, data: { code } });

describe('account numbers', () => {
  beforeEach(() => {
    vi.stubEnv('METADATA_SERVICE_URL', 'https://metadata.test');
    vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test-service-token');
    vi.stubGlobal('fetch', request);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetAllMocks(); });

  it('preserves manual numbers without consuming a sequence', async () => {
    expect(await accountCode(db, 't', { code: 'ERP-42' })).toBe('ERP-42');
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the authenticated tenant and skips numbers held by legacy records', async () => {
    request.mockResolvedValueOnce(allocated('A-1')).mockResolvedValueOnce(allocated('A-2'));
    findFirst.mockResolvedValueOnce({ id: 'old' }).mockResolvedValueOnce(null);
    expect(await accountCode(db, 't', { industry: 'Healthcare' })).toBe('A-2');
    expect(request).toHaveBeenCalledWith('https://metadata.test/api/v1/internal/codes/ACCOUNT/allocate',
      expect.objectContaining({ headers: expect.objectContaining({ 'x-tenant-id': 't' }),
        body: JSON.stringify({ tenantId: 't', category: 'Healthcare' }) }));
    expect(findFirst).toHaveBeenCalledWith({
      where: { tenantId: 't', deletedAt: {}, code: { equals: 'A-1', mode: 'insensitive' } }, select: { id: true },
    });
  });

  it('allows ordinary creation without inventing numbers when configuration or metadata is absent', async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 404 })).mockRejectedValueOnce(new Error('offline'));
    expect(await accountCode(db, 't', {})).toBeNull();
    expect(await accountCode(db, 't', {})).toBeNull();
    vi.stubEnv('METADATA_SERVICE_URL', '');
    expect(await accountCode(db, 't', {})).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
