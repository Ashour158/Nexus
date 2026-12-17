import { afterEach, expect, it, vi } from 'vitest';
import { erpRuntime } from './runtime.js';

const mocks = vi.hoisted(() => ({
  subscribe: vi.fn(), start: vi.fn(), disconnect: vi.fn(async () => undefined),
  consume: vi.fn(), schedule: vi.fn(), drain: vi.fn(),
}));
vi.mock('@nexus/kafka', () => ({
  TOPICS: { ACCOUNTS: 'accounts', QUOTES: 'quotes', INVOICES: 'invoices' },
  NexusConsumer: class {
    on() {}
    subscribe = mocks.subscribe;
    start = mocks.start;
    disconnect = mocks.disconnect;
  },
}));
vi.mock('./sync.js', () => ({
  destinations: () => [{ tenantId: 'tenant', legalEntityId: 'entity' }],
  createLedger: (_prisma: unknown, _producer: unknown, scope: unknown) => ({ ...mocks, scope }),
}));
afterEach(() => { vi.useRealTimers(); });

it('shows an unavailable subscription and resumes retained events after startup failure', async () => {
  vi.useFakeTimers();
  mocks.subscribe.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  const service = erpRuntime({} as never, {} as never, vi.fn());
  await service.start();
  expect(await service.health()).toMatchObject({ ok: false });
  await vi.advanceTimersByTimeAsync(1001);
  expect(await service.health()).toMatchObject({ ok: true });
  expect(mocks.subscribe).toHaveBeenLastCalledWith(['accounts', 'quotes', 'invoices'], true);
  expect(mocks.start).toHaveBeenCalledTimes(1);
  await service.stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(mocks.subscribe).toHaveBeenCalledTimes(2);
});
