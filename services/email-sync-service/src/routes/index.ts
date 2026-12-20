import type { FastifyInstance } from 'fastify';
import { ServiceDeps } from './types.js';
import { registerOutlookRoutes } from './outlook.routes.js';
import { registerOauthRoutes } from './oauth.routes.js';
import { registerConnectionRoutes } from './connection.routes.js';
import { registerInboxRoutes } from './inbox.routes.js';
import { registerSendRoutes } from './send.routes.js';
import { registerSyncRoutes } from './sync.routes.js';
import { registerTemplateRoutes } from './templates.routes.js';
import { registerCalendarRoutes } from './calendar.routes.js';

/** Mount every route group. Paths are unchanged from the old single-file app. */
export async function registerRoutes(app: FastifyInstance, deps: ServiceDeps, enc?: { encrypt: (v: string) => string }) {
  registerOauthRoutes(app, deps, enc);
  registerOutlookRoutes(app, deps, enc);
  registerConnectionRoutes(app, deps);
  registerInboxRoutes(app, deps);
  registerSendRoutes(app, deps);
  registerSyncRoutes(app, deps);
  registerTemplateRoutes(app, deps);
  registerCalendarRoutes(app, deps);
}
