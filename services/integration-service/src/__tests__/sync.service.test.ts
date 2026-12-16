import { beforeEach, expect, it, vi } from 'vitest';
import { StartSyncJobSchema } from '@nexus/validation';
import { createSyncService } from '../services/sync.service.js';

const get = vi.hoisted(() => vi.fn());
vi.mock('@nexus/service-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('@nexus/service-utils')>(),
  createHttpClient: () => ({ get }),
}));
beforeEach(() => get.mockReset());

async function sync(provider: string, jobType: string) {
  const connection = { id: 'conn', userId: 'user', provider, accessToken: 'token' };
  const job = { id: 'job', connectionId: 'conn', jobType, connection };
  const jobs = vi.fn(), connections = vi.fn(), publish = vi.fn();
  const db = {
    syncJob: { create: () => job, findUnique: () => job, update: jobs },
    oAuthConnection: { findFirst: () => connection, update: connections },
    syncedCalendarEvent: { upsert: vi.fn() },
  };
  const service = createSyncService(db as never, { publish } as never, { decrypt: String } as never);
  await service.startJob('tenant', StartSyncJobSchema.parse({ connectionId: 'conn', jobType }));
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  return { jobs, connections, event: publish.mock.calls[1][1], upsert: db.syncedCalendarEvent.upsert };
}

it.each([['salesforce', 'contacts_import'], ['hubspot', 'deals_import'],
  ['google', 'contacts_export'], ['microsoft', 'GMAIL_SYNC'], ['other', 'CALENDAR_SYNC']])
('fails unsupported %s/%s without advancing sync state', async (provider, type) => {
  const { jobs, connections, event } = await sync(provider, type);
  expect(jobs.mock.calls.map(([arg]) => arg.data.status)).toEqual(['RUNNING', 'FAILED']);
  expect(connections.mock.calls[1][0].data).toEqual({
    syncStatus: 'FAILED', lastSyncError: expect.stringContaining('CONNECTOR_NOT_IMPLEMENTED'),
  });
  expect(event.type).toBe('integration.sync.failed');
  expect(event.payload.error).toContain('CONNECTOR_NOT_IMPLEMENTED');
  expect(get).not.toHaveBeenCalled();
});

it('records linked Microsoft events across pages', async () => {
  get.mockResolvedValueOnce({ value: [{ id: 'personal' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' })
    .mockResolvedValueOnce({ value: [{ id: 'external', body: { content: 'activityId:crm-42' } }] });
  const { event, upsert } = await sync('microsoft', 'CALENDAR_SYNC');
  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
    create: expect.objectContaining({ tenantId: 'tenant', activityId: 'crm-42', provider: 'microsoft' }),
  }));
  expect(event.payload.processedRecords).toBe(1);
});

it('distinguishes empty results from transport errors', async () => {
  get.mockResolvedValueOnce({ value: [] }).mockRejectedValueOnce(new Error('offline'));
  expect((await sync('microsoft', 'CALENDAR_SYNC')).event.type).toBe('integration.sync.completed');
  expect((await sync('microsoft', 'CALENDAR_SYNC')).event.type).toBe('integration.sync.failed');
});
