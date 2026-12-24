import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerTicketRoutes } from './tickets.routes.js';

it('verifies tenant and membership before a marketer can hand off a ticket, without granting ticket reads', async () => {
  const app = Fastify();
  const campaignId = 'c123456789012345678901234';
  const memberId = 'c223456789012345678901234';
  const entityId = 'c323456789012345678901234';
  const createTicket = vi.fn().mockResolvedValue({number:'T-1',id:'private-key'});
  app.addHook('onRequest', async request => {
    Object.assign(request, {user: {tenantId:'workspace',sub:'marketer',permissions:['campaigns:update','campaigns:read']}});
  });
  await registerTicketRoutes(app, {createTicket} as never);
  const send = () => app.inject({method:'POST',url:'/api/v1/tickets/campaign-handoff',headers:{authorization:'Bearer example'},
    payload:{campaignId,memberId,subject:'Follow up'}});
  const audience = (tenantId: string) => Response.json({data:[{tenantId,campaignId,id:memberId,entityId,entityType:'CONTACT',email:'user@example.test'}]});
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(audience('other')).mockResolvedValueOnce(audience('workspace')));
  try {
    expect((await send()).statusCode).toBe(403);
    expect(createTicket).not.toHaveBeenCalled();
    const response = await send();
    expect(response.statusCode).toBe(201);
    expect(response.json().data).toEqual({number:'T-1'});
    expect(createTicket).toHaveBeenCalledWith('workspace','marketer',expect.objectContaining({
      requesterContactId:entityId,requesterEmail:'user@example.test',customFields:{campaignId},
    }));
    expect((await app.inject({url:'/api/v1/tickets'})).statusCode).toBe(403);
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
