/**
 * Knowledge base depth: categories, article search, and the cross-service
 * article lookup.
 *
 * Every assertion reads the result back through the API after driving the write
 * through the API. The search path is SQL (`to_tsvector` + `ts_headline` with an
 * `ILIKE` fallback), so a mocked database would prove nothing here.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { ROLE_PERMISSIONS } from '@nexus/service-utils';
import { buildKnowledgeApp, resetKbDb, type KnowledgeTestApp } from './support/kb-app.js';
import {
  INTERNAL_SERVICE_TOKEN,
  KB_DB_URL,
  TENANT_B,
  authHeader,
  describeWithDb,
} from './support/harness.js';

describeWithDb('knowledge base depth', KB_DB_URL, () => {
  let ctx: KnowledgeTestApp;
  let admin: Record<string, string>;

  beforeAll(async () => {
    ctx = await buildKnowledgeApp();
    admin = authHeader(ctx.app);
  });

  afterAll(async () => {
    await ctx?.close();
  });

  beforeEach(async () => {
    await resetKbDb(ctx.prisma);
    ctx.producer.published.length = 0;
  });

  /** Create a category through the API and return its id. */
  async function createCategory(name: string, parentCategoryId?: string): Promise<string> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/categories',
      headers: admin,
      payload: { name, ...(parentCategoryId ? { parentCategoryId } : {}) },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).data.id;
  }

  /** Create an article through the API and return its id. */
  async function createArticle(input: {
    title: string;
    body: string;
    categoryId?: string;
    tags?: string[];
    status?: 'DRAFT' | 'PUBLISHED';
    attachments?: {name:string; content:string}[];
  }): Promise<string> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/articles',
      headers: admin,
      payload: { status: 'PUBLISHED', ...input },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).data.id;
  }

  it('builds a category tree with per-branch article counts', async () => {
    const parent = await createCategory('Email and SMTP');
    const child = await createCategory('Deliverability', parent);
    await createArticle({
      title: 'Reset your SMTP password',
      body: 'Open Settings, then Mail, then Reset credentials and follow the prompt.',
      categoryId: child,
    });
    // A draft must not be counted: the tree is the published view.
    await createArticle({
      title: 'Internal runbook',
      body: 'Not for agents yet.',
      categoryId: child,
      status: 'DRAFT',
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/categories/tree',
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const tree = JSON.parse(res.payload).data;
    expect(tree).toHaveLength(1);
    expect(tree[0].id).toBe(parent);
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0].id).toBe(child);
    expect(tree[0].children[0].articleCount).toBe(1);
    expect(tree[0].articleCount).toBe(0);
  });

  it('searches articles full-text, ranks the hit and never returns drafts', async () => {
    const category = await createCategory('Billing');
    await createArticle({
      title: 'Fix a failed invoice payment',
      body: 'When a card is declined the invoice stays open. Ask the customer to update the payment method, then retry the charge.',
      categoryId: category,
    });
    await createArticle({
      title: 'Refund policy',
      body: 'Refunds are available for 30 days on annual plans.',
      categoryId: category,
    });
    await createArticle({
      title: 'Declined card playbook (draft)',
      body: 'Draft notes about declined cards.',
      categoryId: category,
      status: 'DRAFT',
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/search?q=declined%20invoice',
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.mode).toBe('fulltext');
    expect(body.total).toBe(1);
    expect(body.data[0].title).toBe('Fix a failed invoice payment');
    // ts_headline marks the matched terms, which is what the UI highlights.
    expect(body.data[0].snippet).toContain('**');
  });

  it('falls back to a substring match when full-text finds nothing', async () => {
    await createArticle({
      title: 'IMAP server settings',
      body: 'Use IMAP4rev1 on port 993 with TLS for every mailbox.',
    });

    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/search?q=IMAP4r',
      headers: admin,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.mode).toBe('substring');
    expect(body.total).toBe(1);
    expect(body.data[0].title).toBe('IMAP server settings');
  });

  it('lists a branch with or without its children', async () => {
    const parent = await createCategory('Hardware');
    const child = await createCategory('Printers', parent);
    await createArticle({ title: 'Printer offline', body: 'Power cycle the printer.', categoryId: child });
    await createArticle({ title: 'Laptop battery', body: 'Run a battery report.', categoryId: parent });

    const shallow = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/knowledge/categories/${parent}/articles`,
      headers: admin,
    });
    expect(shallow.statusCode).toBe(200);
    expect(JSON.parse(shallow.payload).data.map((a: any) => a.title)).toEqual(['Laptop battery']);

    const deep = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/knowledge/categories/${parent}/articles?includeChildren=true`,
      headers: admin,
    });
    const deepTitles = JSON.parse(deep.payload).data.map((a: any) => a.title).sort();
    expect(deepTitles).toEqual(['Laptop battery', 'Printer offline']);
  });

  it('serves article summaries to a service caller and nothing to an unauthenticated one', async () => {
    const id = await createArticle({
      title: 'Two-factor recovery codes',
      body: 'Recovery codes live in the vault. Do not read them aloud.',
    });

    const anonymous = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/internal/knowledge/articles?ids=${id}`,
      headers: { 'x-tenant-id': 'tenant-alpha' },
    });
    expect(anonymous.statusCode).toBe(401);

    const wrongToken = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/internal/knowledge/articles?ids=${id}`,
      headers: { 'x-service-token': 'not-the-token', 'x-tenant-id': 'tenant-alpha' },
    });
    expect(wrongToken.statusCode).toBe(401);

    const ok = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/internal/knowledge/articles?ids=${id}`,
      headers: { 'x-service-token': INTERNAL_SERVICE_TOKEN, 'x-tenant-id': 'tenant-alpha' },
    });
    expect(ok.statusCode).toBe(200);
    const items = JSON.parse(ok.payload).data.items;
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Two-factor recovery codes');
    // The lookup is for rendering a link: the body must never travel with it.
    expect(items[0].body).toBeUndefined();

    const otherTenant = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/internal/knowledge/articles?ids=${id}`,
      headers: { 'x-service-token': INTERNAL_SERVICE_TOKEN, 'x-tenant-id': TENANT_B },
    });
    expect(JSON.parse(otherTenant.payload).data.items).toHaveLength(0);
  });

  it('isolates attachments and drafts until an editor publishes', async () => {
    const reader = authHeader(ctx.app,{ roles: ['SALES_REP'], permissions: ROLE_PERMISSIONS.SALES_REP });
    const files = [{name:'notes.txt', content: Buffer.from('editor notes').toString('base64')}];
    const id = await createArticle({title:'Confidential',body:'Editorial text',status:'DRAFT',attachments:files});
    const base = '/api/v1/knowledge/articles/' + id;
    const get = (url: string, headers = reader) => ctx.app.inject({method:'GET',url,headers});
    expect((await get(base)).statusCode).toBe(404);
    expect((await get(base,admin)).json().data.attachments).toEqual(files);
    expect((await get('/api/v1/knowledge/articles?status=DRAFT')).json().data).toEqual([]);
    expect((await get('/api/v1/knowledge/search?q=Confidential&status=DRAFT')).json().data).toEqual([]);
    // Readers can log a view of a published article. Drafts are never
    // visible through this counter, including to editors.
    for (const headers of [reader, admin]) {
      expect((await ctx.app.inject({method:'POST',url:base+'/view',headers})).statusCode).toBe(404);
    }
    expect((await ctx.app.inject({method:'POST',url:base+'/publish',headers:reader})).statusCode).toBe(403);
    expect((await ctx.app.inject({method:'POST',url:base+'/publish',headers:admin})).statusCode).toBe(200);
    expect((await ctx.app.inject({method:'POST',url:base+'/view',headers:reader})).statusCode).toBe(200);
    expect((await get(base)).json().data.attachments).toEqual(files);
  });

  it('lets an agent read the KB and refuses the write', async () => {
    // The real role grant, not a hand-built list: this is the mapping that
    // decides whether the people who answer tickets can open the KB at all.
    const agent = authHeader(ctx.app, {
      roles: ['SALES_REP'],
      permissions: ROLE_PERMISSIONS.SALES_REP,
    });

    // Every knowledge route an agent legitimately needs, not just one: a gap
    // in one of them is a broken screen.
    const reads = [
      '/api/v1/knowledge/search?q=anything',
      '/api/v1/knowledge/categories/tree',
      '/api/v1/knowledge/categories',
      '/api/v1/knowledge/articles',
    ];
    for (const url of reads) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: agent });
      expect(res.statusCode, `${url} for a SALES_REP`).toBe(200);
    }

    const write = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/articles',
      headers: agent,
      payload: { title: 'Agent-authored article', body: 'Should not land.' },
    });
    expect(write.statusCode).toBe(403);
    expect(await ctx.prisma.kbArticle.count()).toBe(0);
  });

  it('refuses a principal without the knowledge grant on every KB route', async () => {
    // tickets:read alone is not a knowledge grant. Central route authorization
    // derives `knowledge` from the path and denies before the handler runs, so
    // this is a 403 on reads too, not just writes.
    const ticketOnly = authHeader(ctx.app, { roles: ['SALES_REP'], permissions: ['tickets:read'] });
    const urls = [
      '/api/v1/knowledge/search?q=anything',
      '/api/v1/knowledge/categories/tree',
      '/api/v1/knowledge/articles',
    ];
    for (const url of urls) {
      const res = await ctx.app.inject({ method: 'GET', url, headers: ticketOnly });
      expect(res.statusCode, `${url} without knowledge:read`).toBe(403);
    }
  });

  it('rejects an empty search instead of returning the whole knowledge base', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/knowledge/search?q=',
      headers: admin,
    });
    // 422 is this repo's ValidationError mapping.
    expect(res.statusCode).toBe(422);
  });
});
