/**
 * The sharing guard's behaviour, and the five parent-list checks, without a
 * database.
 *
 * What is proven here: the guard refuses (403), 404s a missing parent, and lets
 * a load failure become a 500 rather than an allow; the parent-list helper
 * refuses a parent the caller cannot read with the same wording, 404s a missing
 * one, and passes a readable one through. What is proven by the second describe:
 * each of the five list routes calls the helper, so the behaviour is wired to the
 * route rather than sitting unused beside it.
 *
 * What is NOT proven here: that the whole request path answers that way through
 * Fastify - that is the e2e's job.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/sharing.js', () => ({
  canAccessRecord: vi.fn(),
  loadRecordForAccess: vi.fn(),
}));

import { canAccessRecord, loadRecordForAccess } from '../lib/sharing.js';
import { parentSharingRefusal, recordSharingGuard } from '../lib/record-sharing-guard.js';

const JWT = { tenantId: 'tenant-a', sub: 'user-1', permissions: [] } as never;
const prisma = {} as never;

function fakeReply() {
  const reply = {
    status: 0,
    body: undefined as unknown,
    code(status: number) {
      reply.status = status;
      return reply;
    },
    send(body: unknown) {
      reply.body = body;
      return reply;
    },
  };
  return reply;
}

function fakeRequest(pattern: string, params: Record<string, string> = { id: 'row-1' }) {
  return { url: pattern.replace(':id', params.id ?? ''), routeOptions: { url: pattern }, params, user: JWT, id: 'req-1' } as never;
}

const mockedCan = canAccessRecord as unknown as ReturnType<typeof vi.fn>;
const mockedLoad = loadRecordForAccess as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockedCan.mockReset();
  mockedLoad.mockReset();
});

describe('the record-sharing guard', () => {
  it.each(['account','contact','deal','lead'])('loads an archived %s only on restore and requires write sharing', async (module) => {
    const row = { id: 'row-1', ownerId: 'user-1', tenantId: 'tenant-a' };
    const findFirst = vi.fn().mockResolvedValue(row);
    const request = Object.assign(fakeRequest('/api/v1/'+module+'s/:id/restore'), {method: 'POST'});
    const reply = fakeReply();
    mockedCan.mockResolvedValue(false);
    await recordSharingGuard({ [module]: { findFirst } } as never)(request, reply as never);
    expect(findFirst).toHaveBeenCalledWith({where: { tenantId: 'tenant-a', id: 'row-1', deletedAt: { not: null } }});
    expect(mockedCan.mock.calls[0]?.[5]).toBe('write');
    expect(reply.status).toBe(403);
    expect(mockedLoad).not.toHaveBeenCalled();
  });
  it('refuses a sub-route whose parent the caller cannot read: 403 with the record wording', async () => {
    mockedLoad.mockResolvedValue({ id: 'row-1', tenantId: 'tenant-a', ownerId: 'someone-else' });
    mockedCan.mockResolvedValue(false);
    const reply = fakeReply();
    await recordSharingGuard(prisma)(fakeRequest('/accounts/:id/timeline'), reply as never);
    expect(reply.status).toBe(403);
    expect(JSON.stringify(reply.body)).toContain('You do not have read access to this record');
  });

  it('answers 404 for a parent that does not exist, not an allow', async () => {
    mockedLoad.mockResolvedValue(null);
    const reply = fakeReply();
    await recordSharingGuard(prisma)(fakeRequest('/deals/:id/audit'), reply as never);
    expect(reply.status).toBe(404);
    expect(mockedCan).not.toHaveBeenCalled();
  });

  it('lets a load failure become an error rather than an allow', async () => {
    mockedLoad.mockRejectedValue(new Error('connection reset'));
    const reply = fakeReply();
    await expect(
      recordSharingGuard(prisma)(fakeRequest('/contacts/:id/attachments'), reply as never)
    ).rejects.toThrow('connection reset');
    expect(reply.status).toBe(0);
  });

  it('passes a readable parent through untouched', async () => {
    mockedLoad.mockResolvedValue({ id: 'row-1', tenantId: 'tenant-a', ownerId: 'user-1' });
    mockedCan.mockResolvedValue(true);
    const reply = fakeReply();
    await recordSharingGuard(prisma)(fakeRequest('/leads/:id/documents'), reply as never);
    expect(reply.status).toBe(0);
  });

  it('skips the four record roots, which evaluate sharing themselves', async () => {
    const reply = fakeReply();
    for (const url of ['/accounts/:id', '/contacts/:id', '/deals/:id', '/leads/:id']) {
      await recordSharingGuard(prisma)(fakeRequest(url), reply as never);
    }
    expect(mockedLoad).not.toHaveBeenCalled();
    expect(reply.status).toBe(0);
  });
});

describe('a list filtered by a parent record', () => {
  it('refuses when the caller cannot read the parent: 403, not an empty list', async () => {
    mockedLoad.mockResolvedValue({ id: 'acc-1', tenantId: 'tenant-a', ownerId: 'someone-else' });
    mockedCan.mockResolvedValue(false);
    const refusal = await parentSharingRefusal(prisma, JWT, 'req-1', [['account', 'acc-1']]);
    expect(refusal?.status).toBe(403);
    expect(JSON.stringify(refusal?.body)).toContain('You do not have read access to this record');
  });

  it('answers 404 for a parent that does not exist', async () => {
    mockedLoad.mockResolvedValue(null);
    const refusal = await parentSharingRefusal(prisma, JWT, 'req-1', [['contact', 'gone']]);
    expect(refusal?.status).toBe(404);
  });

  it('passes a readable parent through, so the refusal cannot be "refuse everything"', async () => {
    mockedLoad.mockResolvedValue({ id: 'acc-1', tenantId: 'tenant-a', ownerId: 'user-1' });
    mockedCan.mockResolvedValue(true);
    const refusal = await parentSharingRefusal(prisma, JWT, 'req-1', [['account', 'acc-1']]);
    expect(refusal).toBeNull();
    expect(mockedCan).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the list names no parent', async () => {
    const refusal = await parentSharingRefusal(prisma, JWT, 'req-1', [['account', undefined]]);
    expect(refusal).toBeNull();
    expect(mockedLoad).not.toHaveBeenCalled();
  });
});

describe('the five list routes call the parent check', () => {
  const routes: Array<[string, string]> = [
    ['activities.routes.ts', "'/activities',"],
    ['contacts.routes.ts', "'/contacts',"],
    ['deals.routes.ts', "'/deals',"],
    ['email-threads.routes.ts', "'/email-threads',"],
    ['notes.routes.ts', "'/notes',"],
  ];

  it.each(routes)('%s wires parentSharingRefusal into its list handler', (file, route) => {
    const text = readFileSync(join(__dirname, '..', 'routes', file), 'utf8');
    const start = text.indexOf(route);
    expect(start, `${file} does not register ${route}`).toBeGreaterThan(-1);
    const handler = text.slice(start, text.indexOf('r.get(', start + route.length) === -1 ? undefined : text.indexOf('r.get(', start + route.length));
    expect(handler, `${file} registers ${route} without the parent check`).toContain('parentSharingRefusal');
  });
});
