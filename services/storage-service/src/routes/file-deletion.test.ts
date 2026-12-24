import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerFilesRoutes } from './files.routes.js';
import { globalErrorHandler } from '@nexus/service-utils';

it('requires both uploader ownership and current record access, or admin authority', async () => {
  const app = Fastify();
  const user = {tenantId:'tenant',sub:'rep',roles:['SALES_REP'],permissions:['deals:update']};
  const files = {
    metadata:vi.fn(async () => ({uploadedBy:'rep',entityType:'DEAL',entityId:'deal'})),
    deleteFile:vi.fn(),
  };
  app.setErrorHandler(globalErrorHandler);
  app.addHook('onRequest', async req => {Object.assign(req,{user});});
  await registerFilesRoutes(app,files as never);
  const remove = () => app.inject({method:'DELETE',url:'/api/v1/files/file',headers:{authorization:'Bearer member'}});
  vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(Response.json({}, {status:403}))
    .mockResolvedValueOnce(Response.json({data:{id:'deal'}})));
  try {
    expect((await remove()).statusCode).toBe(403);
    user.sub = 'other';
    expect((await remove()).statusCode).toBe(403);
    expect(files.deleteFile).not.toHaveBeenCalled();
    user.sub = 'rep';
    expect((await remove()).statusCode).toBe(200);
    user.sub = 'administrator';
    user.roles = ['ADMIN'];
    user.permissions = ['settings:*'];
    expect((await remove()).statusCode).toBe(200);
    expect(files.deleteFile).toHaveBeenCalledTimes(2);
  } finally {vi.unstubAllGlobals(); await app.close();}
});
