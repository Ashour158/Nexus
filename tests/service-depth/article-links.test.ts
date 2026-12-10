/**
 * A knowledge article attached to a ticket, across two services.
 *
 * ticket-service stores only the article id; the title it shows comes from
 * knowledge-service over HTTP. That call is the part a unit test cannot prove,
 * so this suite starts both services on real ports and lets them talk.
 *
 * It also proves the degradation rule: when the knowledge base is unreachable
 * the ticket screen still loads, with the ids intact and `hydrated: false`.
 * A ticket must never fail to open because the KB is having a bad day.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  buildKnowledgeApp,
  resetKbDb,
  type KnowledgeTestApp,
} from '../../services/knowledge-service/src/__tests__/support/kb-app.js';
import {
  INTERNAL_SERVICE_TOKEN,
  KB_DB_URL,
  authHeader as kbAuth,
  describeWithDb,
} from '../../services/knowledge-service/src/__tests__/support/harness.js';
import {
  buildTicketApp,
  resetTicketDb,
  type TicketTestApp,
} from '../../services/ticket-service/src/__tests__/support/ticket-app.js';
import {
  TICKET_DB_URL,
  authHeader as ticketAuth,
} from '../../services/ticket-service/src/__tests__/support/harness.js';

const KB_PORT = 4023;
const DEAD_PORT = 4024;

describeWithDb('ticket article links across services', KB_DB_URL && TICKET_DB_URL, () => {
  let kb: KnowledgeTestApp;
  let tickets: TicketTestApp;

  beforeAll(async () => {
    // The knowledge base must already be listening before ticket-service reads
    // from it, so it goes up first, on a real port.
    process.env.KNOWLEDGE_SERVICE_URL = `http://127.0.0.1:${KB_PORT}`;
    process.env.INTERNAL_SERVICE_TOKEN = INTERNAL_SERVICE_TOKEN;
    process.env.KB_HYDRATE_TIMEOUT_MS = '2000';
    kb = await buildKnowledgeApp();
    await kb.app.listen({ port: KB_PORT, host: '127.0.0.1' });
    tickets = await buildTicketApp();
  });

  afterAll(async () => {
    await tickets?.close();
    await kb?.close();
  });

  beforeEach(async () => {
    await resetKbDb(kb.prisma);
    await resetTicketDb(tickets.prisma);
    process.env.KNOWLEDGE_SERVICE_URL = `http://127.0.0.1:${KB_PORT}`;
  });

  async function createArticle(title: string, body: string): Promise<string> {
    const res = await kb.app.inject({
      method: 'POST',
      url: '/api/v1/knowledge/articles',
      headers: kbAuth(kb.app),
      payload: { title, body, status: 'PUBLISHED' },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).data.id;
  }

  async function createTicket(subject: string): Promise<string> {
    const res = await tickets.app.inject({
      method: 'POST',
      url: '/api/v1/tickets',
      headers: ticketAuth(tickets.app),
      payload: { subject },
    });
    expect(res.statusCode).toBe(201);
    return JSON.parse(res.payload).data.id;
  }

  it('links an article and shows its title, read from the other service', async () => {
    const articleId = await createArticle('Reset your SMTP password', 'Settings, then Mail.');
    const ticketId = await createTicket('Cannot send email');

    const link = await tickets.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
      payload: { articleId, note: 'Sent to the customer' },
    });
    expect(link.statusCode).toBe(201);

    const list = await tickets.app.inject({
      method: 'GET',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
    });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    expect(body.hydrated).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].articleId).toBe(articleId);
    // The title came over HTTP from knowledge-service's own database.
    expect(body.data[0].title).toBe('Reset your SMTP password');

    const mostLinked = await tickets.app.inject({
      method: 'GET',
      url: '/api/v1/tickets/articles/most-linked',
      headers: ticketAuth(tickets.app),
    });
    const top = JSON.parse(mostLinked.payload).data[0];
    expect(top.articleId).toBe(articleId);
    expect(top.links).toBe(1);
    expect(top.title).toBe('Reset your SMTP password');
  });

  it('still returns the link with ids when the knowledge base is unreachable', async () => {
    const articleId = await createArticle('Printer offline', 'Power cycle the printer.');
    const ticketId = await createTicket('Printer will not print');
    await tickets.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
      payload: { articleId },
    });

    // Nothing listens on the dead port: this is the knowledge base being down.
    process.env.KNOWLEDGE_SERVICE_URL = `http://127.0.0.1:${DEAD_PORT}`;

    const list = await tickets.app.inject({
      method: 'GET',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
    });
    expect(list.statusCode).toBe(200);
    const body = JSON.parse(list.payload);
    expect(body.hydrated).toBe(false);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].articleId).toBe(articleId);
    expect(body.data[0].title).toBeUndefined();
  });

  it('unlinks an article and stops showing it', async () => {
    const articleId = await createArticle('Refund policy', '30 days on annual plans.');
    const ticketId = await createTicket('Refund question');
    await tickets.app.inject({
      method: 'POST',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
      payload: { articleId },
    });

    const removed = await tickets.app.inject({
      method: 'DELETE',
      url: `/api/v1/tickets/${ticketId}/articles/${articleId}`,
      headers: ticketAuth(tickets.app),
    });
    expect(removed.statusCode).toBe(200);

    const list = await tickets.app.inject({
      method: 'GET',
      url: `/api/v1/tickets/${ticketId}/articles`,
      headers: ticketAuth(tickets.app),
    });
    expect(JSON.parse(list.payload).data).toHaveLength(0);
  });
});
