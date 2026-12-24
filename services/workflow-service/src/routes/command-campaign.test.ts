import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { registerCommandJourneysRoutes } from './command-journeys.routes.js';

it('rejects ghost IDs, checks consent, and enrolls the verified contact on the published campaign journey', async () => {
  const app = Fastify();
  let campaigns = false;
  app.addHook('onRequest', async request => {
    Object.assign(request, {user:{tenantId:'tenant',permissions:campaigns ? ['campaigns:update'] : ['workflows:execute']}});
  });
  const id = 'c123456789012345678901234';
  const journey = {id,entityType:'contact',entryTrigger:{event:'campaign.enrolled'},steps:[{id:'done',type:'GOAL'}],status:'ACTIVE'};
  const upsert = vi.fn().mockImplementation(async ({create})=>create);
  await registerCommandJourneysRoutes(app,{commandJourney:{findFirst:async()=>journey},commandJourneyEnrollment:{upsert}} as never,
    {publish:vi.fn().mockResolvedValue(undefined)} as never);
  app.setErrorHandler((err, _request, reply) => reply.code(400).send({message:(err as Error).message}));
  const send = () => app.inject({method:'POST',url:'/api/v1/command-center/journeys/' + id +
    (campaigns ? '/campaign-enroll' : '/enroll'),headers:{authorization:'Bearer example'},payload:{entityId:'c123456789012345678901235'}});
  const allowed = (gdprConsent: boolean) => Response.json({data:{id:'c123456789012345678901235',gdprConsent,doNotEmail:false,email:'contact@example.test'}});
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response('',{status:404})).mockResolvedValueOnce(allowed(false)).mockResolvedValueOnce(allowed(true)));
  try {
    expect((await send()).json().message).toMatch(/not found/);
    campaigns = true;
    expect((await send()).json().message).toMatch(/permission/);
    expect(upsert).not.toHaveBeenCalled();
    const success = await send();
    expect(success.statusCode).toBe(201);
    expect(success.json().data).toEqual({id:upsert.mock.calls[0][0].create.id,created:true,status:'ACTIVE'});
    expect(upsert.mock.calls[0][0].create.context.contactId).toBe('c123456789012345678901235');
  } finally {
    vi.unstubAllGlobals();
    await app.close();
  }
});
