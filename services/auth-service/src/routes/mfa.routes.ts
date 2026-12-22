import type { FastifyInstance } from 'fastify';
import { runInTenantScope, ValidationError, UnauthorizedError } from '@nexus/service-utils';
import type { AuthPrisma } from '../prisma.js';
import { createSession } from '../services/session-auth.js';
import { withAuthUserId } from '../lib/email-scope.js';
import { rawLookupClientForRoutes } from '../lib/raw-lookup-client.js';
import type { JwksKeyStore } from '../lib/jwt.js';
import {
  setupMfa,
  verifyAndEnableMfa,
  verifyMfaCode,
  disableMfa,
  isMfaEnabled,
  regenerateBackupCodes,
} from '../services/mfa.service.js';

export async function registerMfaRoutes(
  app: FastifyInstance,
  prisma: AuthPrisma,
  keyStore: JwksKeyStore
): Promise<void> {
  await app.register(
    async (r) => {
      // POST /api/v1/auth/mfa/setup — Initiate MFA setup (returns QR code)
      r.post('/auth/mfa/setup', async (request, reply) => {
        const user = request.user as { sub: string; email: string } | undefined;
        if (!user?.sub) throw new UnauthorizedError('Authentication required');

        const result = await setupMfa(prisma, user.sub, user.email);
        return reply.send({ success: true, data: result });
      });

      // POST /api/v1/auth/mfa/enable — Verify first TOTP code and enable MFA
      r.post('/auth/mfa/enable', async (request, reply) => {
        const user = request.user as { sub: string } | undefined;
        if (!user?.sub) throw new UnauthorizedError('Authentication required');

        const { code } = request.body as { code?: string };
        if (!code || typeof code !== 'string') {
          throw new ValidationError('TOTP code is required');
        }

        await verifyAndEnableMfa(prisma, user.sub, code);
        return reply.send({ success: true, data: { enabled: true } });
      });

      // POST /api/v1/auth/mfa/verify — Verify TOTP during login (uses mfaToken)
      r.post('/auth/mfa/verify', async (request, reply) => {
        const { mfaToken, code } = request.body as { mfaToken?: string; code?: string };
        if (!mfaToken || !code) {
          throw new ValidationError('mfaToken and code are required');
        }

        // keyStore.verify returns { payload, protectedHeader }. The cast that used
        // to be here asserted the result WAS the payload, so sub and type were
        // both undefined and every valid challenge token was refused with
        // "Invalid MFA token type" - a correct credential rejected, with a
        // message that blamed the caller. No cast: destructure what the function
        // returns and narrow the two fields at runtime, so a shape change is a
        // type error or a 401 here rather than a lie the compiler cannot see.
        let verified: { payload: Record<string, unknown> };
        try {
          verified = await keyStore.verify(mfaToken);
        } catch {
          throw new UnauthorizedError('Invalid or expired MFA token');
        }

        const sub = verified.payload.sub;
        const tokenType = verified.payload.type;
        if (typeof sub !== 'string' || typeof tokenType !== 'string') {
          request.log.error('mfa verify: a verified mfa token carried no string sub/type claim');
          throw new UnauthorizedError('Invalid MFA token');
        }
        if (tokenType !== 'mfa_challenge') {
          throw new UnauthorizedError('Invalid MFA token type');
        }
        const payload = { sub, type: tokenType };

        // The mfaToken is verified above, so the person is known before anything
        // reads a person-keyed table. Bind app.auth_user_id for the whole read
        // sequence: without it the config read and the user read both return
        // nothing under row level security, and the failure reached the user as
        // "invalid code" - a correct credential rejected with a message that
        // blamed them. The binding is transaction-scoped, so every statement in
        // the callback sees it and the next request cannot inherit it.
        const outcome = await withAuthUserId(rawLookupClientForRoutes(prisma), payload.sub, async (tx) => {
          const client = tx as unknown as AuthPrisma;
          const config = await client.mfaConfiguration.findUnique({ where: { userId: payload.sub } });
          if (!config || !config.enabledAt) return { kind: 'no_config' as const };
          if (!(await verifyMfaCode(client, payload.sub, code))) return { kind: 'bad_code' as const };
          const found = await client.user.findUnique({
            where: { id: payload.sub },
            include: { userRoles: { include: { role: true } } },
          });
          return found ? ({ kind: 'ok' as const, user: found }) : ({ kind: 'no_user' as const });
        });

        // Three failures that used to collapse into one 401 saying the code was
        // wrong. Only one of them is about the code. The other two are this
        // service's problem, and the log has to say which without carrying the
        // mfaToken or the code.
        if (outcome.kind === 'no_config') {
          request.log.error(
            { userId: payload.sub },
            'mfa verify: a valid mfa challenge token names a user with no enabled MFA configuration; check that app.auth_user_id was bound for the read'
          );
          throw new UnauthorizedError('MFA is not configured for this account');
        }
        if (outcome.kind === 'bad_code') {
          throw new UnauthorizedError('Invalid TOTP code or backup code');
        }
        if (outcome.kind === 'no_user') {
          request.log.error(
            { userId: payload.sub },
            'mfa verify: the user behind a valid mfa challenge token could not be read; check that app.auth_user_id was bound for the read'
          );
          throw new UnauthorizedError('MFA could not be completed for this account');
        }

        // Issue full session tokens
        const user = outcome.user;
        if (user.isActive === false) throw new UnauthorizedError('Account suspended');

        const { resolveUserPermissions } = await import('../lib/permissions.js');
        const { roleNames, permissions } = resolveUserPermissions(
          user.userRoles.map((ur) => ur.role)
        );

        // Session creation lives in session-auth so the refresh token is stored
        // hashed here too — a second, hand-rolled insert is how the MFA path ends
        // up with a token shape the refresh endpoint cannot verify.
        // The challenge token is verified and the person is known, so the scope can
        // be entered for the writes that follow. Without it the session insert runs
        // on the scoped client with no tenant and throws, which made a correct code
        // fail at the last step.
        const issued = await runInTenantScope({ tenantId: user.tenantId, userId: user.id }, () =>
          createSession(
            prisma,
            user,
            { userAgent: request.headers['user-agent'], ip: request.ip },
            { mfaVerified: true }
          )
        );

        const jwtPayload = {
          sub: user.id,
          tenantId: user.tenantId,
          email: user.email, accessVersion: user.accessVersion ?? 0,
          roles: roleNames,
          permissions,
        };

        const accessToken = await keyStore.sign({ ...jwtPayload } as Record<string, unknown>, {
          expiresIn: process.env.JWT_EXPIRY ?? '15m',
        });

        return reply.send({
          success: true,
          data: { accessToken, refreshToken: issued.refreshToken, expiresIn: process.env.JWT_EXPIRY ?? '15m' },
        });
      });

      // POST /api/v1/auth/mfa/disable — Disable MFA
      r.post('/auth/mfa/disable', async (request, reply) => {
        const user = request.user as { sub: string } | undefined;
        if (!user?.sub) throw new UnauthorizedError('Authentication required');

        const { code } = request.body as { code?: string };
        if (!code) throw new ValidationError('TOTP code is required');

        await disableMfa(prisma, user.sub, code);
        return reply.send({ success: true, data: { disabled: true } });
      });

      // GET /api/v1/auth/mfa/status — Check MFA status
      r.get('/auth/mfa/status', async (request, reply) => {
        const user = request.user as { sub: string } | undefined;
        if (!user?.sub) throw new UnauthorizedError('Authentication required');

        const enabled = await isMfaEnabled(prisma, user.sub);
        return reply.send({ success: true, data: { enabled } });
      });

      // POST /api/v1/auth/mfa/backup-codes — Regenerate backup codes
      r.post('/auth/mfa/backup-codes', async (request, reply) => {
        const user = request.user as { sub: string } | undefined;
        if (!user?.sub) throw new UnauthorizedError('Authentication required');

        const { code } = request.body as { code?: string };
        if (!code) throw new ValidationError('TOTP code is required');

        const backupCodes = await regenerateBackupCodes(prisma, user.sub, code);
        return reply.send({ success: true, data: { backupCodes } });
      });
    },
    { prefix: '/api/v1' }
  );
}
