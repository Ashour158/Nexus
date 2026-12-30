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

it('rejects blank subjects and unavailable CRM or directory references before creating a ticket',async()=>{
  const app = Fastify();
  const createTicket = vi.fn().mockResolvedValue({id:'t'});
  app.addHook('onRequest',async req=>{
    Object.assign(req,{ user:{tenantId:'workspace',sub:'support',permissions:['tickets:create','tickets:assign']} });
  });
  app.setErrorHandler((err,_,reply)=>reply.code((err as {statusCode?:number}).statusCode ?? 500).send({}));
  await registerTicketRoutes(app,{createTicket} as never);
  const lookup=vi.fn(async (input:string,init:RequestInit)=>{
    const url = new URL(input);
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer agent');
    expect(new Headers(init.headers).get('x-tenant-id')).toBe('workspace');
    if (url.pathname === '/api/v1/accounts/visible') return Response.json({ data: { id: 'visible' } });
    if (url.pathname.startsWith('/api/v1/contacts/') && !url.pathname.endsWith('missing')) {
      const id = url.pathname.split('/').pop();
      return Response.json({ data: { id, accountId: id === 'other' ? 'elsewhere' : 'visible', isActive: id !== 'former' } });
    }
    if(url.pathname === '/api/v1/me/directory'){
      expect(url.searchParams.get('forTicket')).toBe('true');
      return Response.json({data:{data:url.searchParams.get('userId') === 'qualified' ? [{id:'qualified'}] : []}});
    }
    return new Response('',{status:404});
  });
  vi.stubGlobal('fetch',lookup);
  const send=(payload:Record<string,string>)=>app.inject({
    method:'POST',url:'/api/v1/tickets',headers:{authorization:'Bearer agent'},payload:{subject:'Help',...payload},
  });
  try {
    expect((await send({subject:'  '})).statusCode).toBe(422);
    expect((await send({accountId:'missing'})).statusCode).toBe(422);
    expect((await send({requesterContactId:'missing'})).statusCode).toBe(422);
    expect((await send({accountId:'visible',requesterContactId:'other'})).statusCode).toBe(422);
    expect((await send({accountId:'visible',requesterContactId:'former'})).statusCode).toBe(422);
    expect((await send({assigneeId:'readonly'})).statusCode).toBe(422);
    expect(createTicket).not.toHaveBeenCalled();
    expect((await send({accountId:'visible', requesterContactId:'current',assigneeId:'qualified'})).statusCode).toBe(201);
    expect(createTicket).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); await app.close(); }
});
