import type { FastifyInstance } from 'fastify';
import { BUILDER_HTML } from '../builder/page.js';

/**
 * Serve the rule builder.
 *
 * The page is a static document with no data in it, so it needs no session: it
 * asks for an access token in the page itself and calls the same-origin API with
 * it. That keeps the builder usable from an admin's browser without the frontend
 * app, and means an unauthenticated GET /builder reveals nothing.
 *
 * A strict CSP is sent with it: no third-party scripts, no external fonts, no
 * framing. Inline script/style are allowed because the document is one file that
 * ships with the service (there is no build step to produce a separate asset).
 */
export async function registerBuilderRoutes(app: FastifyInstance): Promise<void> {
  app.get('/builder', async (_request, reply) => {
    reply.header(
      'content-security-policy',
      [
        "default-src 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "connect-src 'self'",
        "img-src 'self' data:",
        "form-action 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    return reply.type('text/html; charset=utf-8').send(BUILDER_HTML);
  });
}
