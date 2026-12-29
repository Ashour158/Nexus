import { afterEach, expect, it, vi } from 'vitest';
import { createSequencesService } from './sequences.service.js';
import { createSmsChannel } from '../channels/sms.channel.js';

const mocks = vi.hoisted(() => ({ allowed: vi.fn() }));
vi.mock('./outbox.service.js', () => ({ outreachAllowed: mocks.allowed }));
vi.mock('../lib/crm-client.js', () => ({
  fetchContactEmail: async () => ({ email: 'buyer@example.org' }),
}));

function fixture() {
  mocks.allowed.mockReset().mockResolvedValue(true);
  const row = {
    id: 'en1', tenantId: 'tenant', status: 'ACTIVE', contactId: 'contact', currentStep: 0,
    nextSendAt: new Date(0), sequenceId: 'seq',
    sequence: { isActive: true, steps: [{ templateId: 'welcome' }] },
  };
  const send = vi.fn().mockResolvedValue(undefined);
  const create = vi.fn();
  const db = {
    sequenceEnrollment: {
      findMany: async () => row.status === 'ACTIVE' ? [structuredClone(row)] : [],
      updateMany: async ({ where, data }: { where: Partial<typeof row>; data: Partial<typeof row> }) => {
        if (where.tenantId !== row.tenantId || where.id !== row.id || where.status !== row.status ||
          where.currentStep !== row.currentStep || (where.sequence && !row.sequence.isActive)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    commOutbox: { create },
    emailTemplate: { findFirst: async () => ({ isActive: true }) },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  const service = createSequencesService(db as never, { send }, {
    renderTemplate: () => ({ subject: 'Welcome', htmlBody: 'Hello' }),
  } as never);
  return { row, send, create, poll: () => service.processSequenceQueue('tenant') };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('claims a scheduled step only once even with competing dispatchers', async () => {
  const { poll, row, send } = fixture();
  expect((await Promise.all([poll(), poll()])).sort()).toEqual([0, 1]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(row).toMatchObject({ status: 'COMPLETED', currentStep: 1 });
});

it('preserves unsubscribe or pause while waiting on CRM consent', async () => {
  for (const pause of [true, false]) {
    const { poll, row, send } = fixture();
    mocks.allowed.mockImplementationOnce(async () => {
      if (pause) row.sequence.isActive = false;
      else row.status = 'UNSUBSCRIBED';
      return true;
    });
    expect(await poll()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(row.status).toBe(pause ? 'ACTIVE' : 'UNSUBSCRIBED');
  }
});

it('records one suppression and keeps a consent outage distinct from a withdrawal', async () => {
  const { poll, row, send, create } = fixture();
  mocks.allowed.mockRejectedValueOnce(new Error('CRM unavailable'));
  expect(await poll()).toBe(0);
  expect(row.status).toBe('ACTIVE');
  expect(row.nextSendAt.getTime()).toBeGreaterThan(Date.now());
  row.nextSendAt = new Date(0);
  mocks.allowed.mockResolvedValue(false);
  await Promise.all([poll(), poll()]);
  expect(row.status).toBe('UNSUBSCRIBED');
  expect(send).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'SUPPRESSED' }) });
});

it('records ambiguous SMTP for operator review without repeating the send', async () => {
  const { poll, row, send, create } = fixture();
  send.mockRejectedValueOnce(new Error('timeout'));
  await poll();
  await poll();
  expect(row.status).toBe('REVIEW');
  expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 'FAILED' }) });
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not automatically replay an SMS after a transport error', async () => {
  vi.stubEnv('TWILIO_ACCOUNT_SID', 'test');
  vi.stubEnv('TWILIO_AUTH_TOKEN', 'test');
  vi.stubEnv('TWILIO_FROM', '+10000000000');
  const post = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
  vi.stubGlobal('fetch', post);
  const channel = createSmsChannel({ info: vi.fn(), warn: vi.fn() });
  await expect(channel.send({ to: '+10000000001', body: 'test' })).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
});
