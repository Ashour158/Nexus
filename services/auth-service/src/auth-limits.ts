import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, RouteOptions } from 'fastify';
import { rateLimitResponse } from './rate-limit-response.js';

export async function registerAuthLimits(app: FastifyInstance) {
  // The plugin snapshots each route's config in its own onRoute hook.
  // Set the endpoint budget before registering that hook.
  app.addHook('onRoute', (routeOptions: RouteOptions) => {
    if (
      routeOptions.url.includes('/login') ||
      routeOptions.url.includes('/forgot-password') ||
      routeOptions.url.includes('/reset-password') ||
      routeOptions.url.includes('/mfa/verify') ||
      // Accepting an invitation creates a user and issues a session, so it gets
      // the same tight budget as login rather than the global 300/min.
      routeOptions.url.includes('/auth/invite/accept')
    ) {
      routeOptions.config = {
        ...routeOptions.config,
        rateLimit: { max: 10, timeWindow: '1 minute' },
      };
    }
    if (routeOptions.url.includes('/users/:slug/availability')) {
      routeOptions.config = {
        ...routeOptions.config,
        rateLimit: { max: 20, timeWindow: '1 minute' },
      };
    }
  });

  await app.register(rateLimit, {
    // createService already limits normal routes per tenant and user. A
    // second IP bucket here would pool all sessions behind the same BFF.
    global: false,
    max: 300,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, context) => rateLimitResponse(context.after),
  });
}
