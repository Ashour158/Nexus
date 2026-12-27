import { beforeEach, expect, it, vi } from 'vitest';
import { saveAccount } from './account-save';

const { patch, get, session } = vi.hoisted(() => ({
  patch: vi.fn(), get: vi.fn(), session: { tenantId: 'north', userId: 'rep' },
}));
vi.mock('axios', () => ({
  default: { create: () => ({
    patch, get, interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  }) },
}));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: { getState: () => session } }));

const edit = {
  tenantId: 'north', id: 'ac123', ifMatch: '2026-12-27T08:00:00.000Z',
  data: { name: 'Clinic', annualRevenue: 105, tags: ['A'], customFields: { region: 'West' } },
};
const record = {
  tenantId: edit.tenantId, id: edit.id, ...edit.data,
  annualRevenue: '105', updatedAt: '2026-12-27T08:00:01.000Z',
};
const read = (fields = {}) => ({ data: { success: true, data: { ...record, ...fields } } });

beforeEach(() => {
  vi.resetAllMocks();
  session.userId = 'rep';
  patch.mockRejectedValue({ code: 'ECONNABORTED' });
  get.mockResolvedValue(read());
});

it('uses the exact starting revision and verifies all values on a lost response without replay', async () => {
  await expect(saveAccount(edit)).resolves.toBe('confirmed');
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch).toHaveBeenCalledWith('/accounts/ac123', edit.data,
    { headers: { 'If-Match': JSON.stringify(edit.ifMatch) }, accountWriter: { ...session } });
  expect(get).toHaveBeenCalledWith('/accounts/ac123',
    { headers: { 'Cache-Control': 'no-cache' }, timeout: 8000 });
});

it('lets the seller recheck after a delayed commit without ever posting a second change', async () => {
  get.mockResolvedValueOnce(read({ updatedAt: edit.ifMatch }));
  await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'unknown' });
  await expect(saveAccount({ ...edit, checkOnly: true })).resolves.toBe('confirmed');
  expect(patch).toHaveBeenCalledTimes(1);
});

it('keeps queued approval distinct from an applied update', async () => {
  patch.mockResolvedValueOnce({ status: 202, data: { success: true, requiresReview: true, pendingChangeId: 'pending' } });
  await expect(saveAccount(edit)).resolves.toBe('review');
  expect(get).not.toHaveBeenCalled();
});

it('handles a normal revision without an extra reconciliation read', async () => {
  patch.mockResolvedValueOnce({ status: 200, ...read() });
  await expect(saveAccount(edit)).resolves.toBe('saved');
  expect(get).not.toHaveBeenCalled();
});

it.each([{ tags: ['B'] }, { customFields: { region: 'East' } }, { annualRevenue: '105.01' }, { name: undefined }])(
  'rejects partial matches or masked fields %j', async fields => {
    patch.mockRejectedValueOnce({ response: { status: 504 } });
    get.mockResolvedValueOnce(read(fields));
    await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'conflict' });
  },
);

it.each([{ tenantId: 'south' }, { id: 'other' }, { updatedAt: 'invalid' }])(
  'does not use unverifiable records %j', async fields => {
    get.mockResolvedValueOnce(read(fields));
    await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'unknown' });
  },
);

it('rejects a changed session while checking a pending write', async () => {
  get.mockImplementationOnce(async () => {
    session.userId = 'other';
    return read();
  });
  await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'session' });
});

it('refuses cross-workspace or unversioned writes before issuing a request', async () => {
  await expect(saveAccount({ ...edit, tenantId: 'south' })).rejects.toMatchObject({ reason: 'session' });
  await expect(saveAccount({ ...edit, ifMatch: '' })).rejects.toMatchObject({ reason: 'conflict' });
  expect(patch).not.toHaveBeenCalled();
});

it.each([403, 412, 422])('does not reinterpret HTTP %i as a successful update', async status => {
  patch.mockRejectedValueOnce({ response: { status } });
  await expect(saveAccount(edit)).rejects.toBeDefined();
  expect(get).not.toHaveBeenCalled();
});

it('leaves the edit unconfirmed when verification is unavailable', async () => {
  get.mockRejectedValueOnce(new Error('offline'));
  await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'unknown' });
});

it('does not report a masked or ignored edit as saved even after a successful HTTP response', async () => {
  patch.mockResolvedValueOnce({ status: 200, ...read({ name: 'Previous name' }) });
  get.mockResolvedValueOnce(read({ name: 'Previous name' }));
  await expect(saveAccount(edit)).rejects.toMatchObject({ reason: 'conflict' });
  expect(patch).toHaveBeenCalledTimes(1);
});

it('distinguishes clearing industry and revenue from empty input or zero', async () => {
  const change = { ...edit, data: { industry: null, annualRevenue: null } };
  get.mockResolvedValueOnce(read({ industry: null, annualRevenue: 0 }));
  await expect(saveAccount(change)).rejects.toMatchObject({ reason: 'conflict' });
  get.mockResolvedValueOnce(read({ industry: null, annualRevenue: null }));
  await expect(saveAccount({ ...change, checkOnly: true })).resolves.toBe('confirmed');
});
