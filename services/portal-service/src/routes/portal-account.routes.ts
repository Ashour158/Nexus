import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PERMISSIONS, requirePermission } from '@nexus/service-utils';
import { inPortalScope, requirePortalSession, readPortalSession } from '../lib/portal-session-guard.js';
import type { createPortalAccountService } from '../services/portal-account.service.js';

/**
 * B9 logged-in portal-user surface. Two route groups:
 *
 *  - Public (`/portal/...`, JWT-bypassed via publicPrefixes): login, invite
 *    accept, and the account-scoped read/accept surfaces, guarded by a portal
 *    SESSION bearer token (verified here, distinct from the end-user JWT).
 *  - Admin (`/api/v1/portal/users`, end-user JWT + SETTINGS perm): provision /
 *    invite / list / disable portal users.
 *
 * TENANT BINDING. Login and invite-accept read one row through a read-only pin
 * (the email, the invite token) because no tenant exists yet; the service binds
 * the tenant that row carries for everything after it. Every session-guarded
 * route below binds the session's tenant with `inPortalScope` before it touches
 * the database, so the policies have something to match.
 */
export async function registerPortalAccountRoutes(
  app: FastifyInstance,
  account: ReturnType<typeof createPortalAccountService>
): Promise<void> {
  // Enforce revocation for every portal session, including self-service routes.
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/portal/')) return;
    const session = readPortalSession(request);
    if (!session) return;
    const current = await inPortalScope(session, () => account.me(session));
    if (!current) return reply.code(401).send({ success: false, error: { code: 'REVOKED', message: 'Portal access has ended.' } });
  });
  // ── Public: portal-user auth ──────────────────────────────────────────────
  app.post('/portal/auth/login', async (request, reply) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(request.body);
    const result = await account.login(body.email, body.password);
    if (!result.ok) {
      // Ambiguous address: an email is unique per tenant, not globally, and the
      // login lookup refuses to pick one portal for the person. Distinct from a
      // wrong password on purpose -- a 401 here would have the user resetting a
      // password that was never the problem.
      if (result.code === 'AMBIGUOUS_ACCOUNT') {
        return reply.code(409).send({
          success: false,
          error: {
            code: 'AMBIGUOUS_ACCOUNT',
            message:
              'More than one portal account uses this email address. Open the portal link your account manager sent you to sign in to the right one.',
            requestId: request.id,
          },
        });
      }
      return reply.code(401).send({ success: false, error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password', requestId: request.id } });
    }
    return reply.send({ success: true, data: result.data });
  });

  // Invite acceptance is performed by the (as-yet unauthenticated) external
  // invitee, so it lives on the PUBLIC `/portal/` prefix and is gated by the
  // single-use invite token itself rather than a session/JWT. The customer sets their own password.
  app.post('/portal/invite/accept', async (request, reply) => {
    const body = z.object({ inviteToken: z.string().regex(/^[a-f0-9]{48}$/), password: z.string().min(12).max(256) }).parse(request.body);
    const result = await account.acceptInvite(body.inviteToken, body.password);
    if (!result.ok) {
      const status = result.code === 'NOT_FOUND' ? 404 : 409;
      return reply.code(status).send({ success: false, error: { code: result.code, message: result.message, requestId: request.id } });
    }
    return reply.send({ success: true, data: result.data });
  });

  app.get('/portal/me', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    const me = await inPortalScope(session, () => account.me(session));
    if (!me) return reply.code(404).send({ success: false, error: { code: 'NOT_FOUND', message: 'Portal user not found', requestId: request.id } });
    return reply.send({ success: true, data: me });
  });

  // ── Public (session-guarded): account-scoped read surfaces ────────────────
  app.get('/portal/quotes', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    return reply.send({ success: true, data: await inPortalScope(session, () => account.listQuotes(session)) });
  });

  app.get('/portal/orders', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    return reply.send({ success: true, data: await inPortalScope(session, () => account.listOrders(session)) });
  });

  app.get('/portal/invoices', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    return reply.send({ success: true, data: await inPortalScope(session, () => account.listInvoices(session)) });
  });

  app.get('/portal/tickets', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    return reply.send({ success: true, data: await inPortalScope(session, () => account.listTickets(session)) });
  });

  app.post('/portal/quotes/:id/accept', async (request, reply) => {
    const session = requirePortalSession(request, reply);
    if (!session) return;
    const { id } = z.object({ id: z.string().min(1) }).parse(request.params);
    const result = await inPortalScope(session, () => account.acceptQuote(session, id));
    if (!result.ok) {
      const status = result.code === 'FORBIDDEN' ? 403 : 502;
      return reply.code(status).send({ success: false, error: { code: result.code, message: result.message, requestId: request.id } });
    }
    return reply.send({ success: true, data: result.data });
  });

  // ── Admin: provision portal users (end-user JWT + SETTINGS perm) ──────────
  app.post('/api/v1/portal/users', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const body = z
      .object({
        accountId: z.string().min(1),
        contactId: z.string().nullable().optional(),
        email: z.string().email(),
        name: z.string().nullable().optional(),
        portalRole: z.enum(['customer', 'partner', 'support']).optional(),
        password: z.string().min(8),
      })
      .parse(request.body);
    return reply.code(201).send({ success: true, data: await account.createUser(tenantId, body) });
  });

  // Invite an external portal user (INVITED status + single-use invite token,
  // no password). Returns the raw inviteToken exactly once (email delivery is a
  // documented out-of-scope hook).
  app.post('/api/v1/portal/users/invite', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, async (request, reply) => {
    const user = (request as unknown as { user: { tenantId: string; sub: string } }).user;
    const body = z
      .object({
        accountId: z.string().min(1),
        contactId: z.string().nullable().optional(),
        email: z.string().email(),
        name: z.string().nullable().optional(),
        portalRole: z.enum(['customer', 'partner', 'support']).default('customer'),
      })
      .parse(request.body);
    return reply.code(201).send({ success: true, data: await account.inviteUser(user.tenantId, user.sub, body) });
  });

  app.get('/api/v1/portal/users', { preHandler: requirePermission(PERMISSIONS.SETTINGS.READ) }, async (request, reply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const query = z.object({ accountId: z.string().optional() }).parse(request.query);
    return reply.send({ success: true, data: await account.listUsers(tenantId, query.accountId) });
  });

  // Disable a portal user (status=DISABLED, blocks login). DELETE kept for
  // backwards-compat; POST /:id/disable is the explicit verb.
  const disableHandler = async (request: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const tenantId = (request as unknown as { user: { tenantId: string } }).user.tenantId;
    const { id } = z.object({ id: z.string().cuid() }).parse(request.params);
    return reply.send({ success: true, data: await account.disableUser(tenantId, id) });
  };
  app.delete('/api/v1/portal/users/:id', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, disableHandler);
  app.post('/api/v1/portal/users/:id/disable', { preHandler: requirePermission(PERMISSIONS.SETTINGS.UPDATE) }, disableHandler);
}
