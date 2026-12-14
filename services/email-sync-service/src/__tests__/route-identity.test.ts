import { describe, expect, it } from 'vitest';
import { MAILBOX, MAILBOX_USER, OTHER_USER, TENANT, makeTestApp } from '../test/helpers.js';

/**
 * A mailbox belongs to the user who owns it.
 *
 * The eight route files in this service took the mailbox owner from the request — a path segment,
 * a query value or a body field — and trusted it. Any authenticated user of the tenant could read a
 * colleague's inbox by changing one segment, read their connection details, or delete the
 * connection outright, which is the destructive half of the same hole.
 *
 * The verified token is now the only identity the service trusts. Each case below fails on the
 * behaviour before this change: a 200 carrying the other user's data, or a delete that reported
 * success and removed the row.
 */
const otherTenant = 'tenant-other';

async function withSecondMailbox(tenantId = TENANT) {
  const ctx = await makeTestApp();
  await ctx.prisma.emailConnection.create({
    data: {
      tenantId,
      userId: OTHER_USER,
      provider: 'gmail',
      email: 'rep2@acme.test',
      accessToken: 'tok-2',
      syncEnabled: true,
    },
  });
  return ctx;
}

describe('another user’s mailbox is not readable', () => {
  it('refuses to list a colleague’s inbox', async () => {
    const ctx = await withSecondMailbox();
    const res = await ctx.app.inject({ method: 'GET', url: `/inbox/${OTHER_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    await ctx.close();
  });

  it('refuses to read a colleague’s connection details', async () => {
    const ctx = await withSecondMailbox();
    const res = await ctx.app.inject({ method: 'GET', url: `/connection/${OTHER_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(res.json())).not.toContain('rep2@acme.test');
    await ctx.close();
  });

  it('refuses to delete a colleague’s connection, and leaves it in place', async () => {
    const ctx = await withSecondMailbox();
    const res = await ctx.app.inject({ method: 'DELETE', url: `/connection/${OTHER_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(403);
    const rows = await ctx.prisma.emailConnection.findMany({ where: { userId: OTHER_USER } });
    expect(rows).toHaveLength(1);
    await ctx.close();
  });

  it('refuses to delete a connection that belongs to another tenant', async () => {
    const ctx = await withSecondMailbox(otherTenant);
    const res = await ctx.app.inject({ method: 'DELETE', url: `/connection/${OTHER_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(403);
    const rows = await ctx.prisma.emailConnection.findMany({ where: { userId: OTHER_USER } });
    expect(rows).toHaveLength(1);
    await ctx.close();
  });

  it('refuses to pull another user’s calendar', async () => {
    const ctx = await withSecondMailbox();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/calendar/pull',
      headers: ctx.auth,
      payload: { userId: OTHER_USER },
    });
    expect(res.statusCode).toBe(403);
    await ctx.close();
  });
});

describe('the caller’s own mailbox still works', () => {
  it('lists the caller’s own inbox', async () => {
    const ctx = await makeTestApp();
    const res = await ctx.app.inject({ method: 'GET', url: `/inbox/${MAILBOX_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(200);
    await ctx.close();
  });

  it('reports the caller’s own connection', async () => {
    const ctx = await makeTestApp();
    const res = await ctx.app.inject({ method: 'GET', url: `/connection/${MAILBOX_USER}`, headers: ctx.auth });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ connected: true, email: MAILBOX, userId: MAILBOX_USER });
    await ctx.close();
  });
});
