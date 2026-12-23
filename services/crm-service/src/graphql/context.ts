import type { NexusProducer } from '@nexus/kafka';
import { verifyBearerToken } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';
import type { CrmPrisma } from '../prisma.js';

export interface GraphQLContext {
  /**
   * The server's own crm client, never a re-derived one. It is the extended
   * client, and that is load-bearing: the extension is what writes the outbox row
   * for a `deal.create`, so a raw client here would leave the web app's deal
   * creations publishing nothing and its timeline empty. Typed rather than `any`
   * so a raw client fails to compile at the call site.
   */
  prisma: CrmPrisma;
  producer?: NexusProducer;
  tenantId: string | null;
  userId: string | null;
  /**
   * The verified principal, whole. Record-level sharing is decided against a person -
   * their roles and their place in the hierarchy - so the payload itself has to reach
   * the resolvers, not only the two fields the old resolvers happened to use.
   */
  jwt: JwtPayload | null;
}

export function buildContext(prisma: CrmPrisma, producer?: NexusProducer) {
  return async function createContext({ request }: { request: Request }): Promise<GraphQLContext> {
    // Trust ONLY the verified JWT: signature + exp/nbf are checked via the same
    // precedence as the REST bootstrap (RS256 via AUTH_JWKS_URL, else HS256 via
    // JWT_SECRET). The previous code read tenantId straight off an `x-tenant-id`
    // header and base64-decoded the JWT body with no signature check, so any
    // caller could spoof both tenant and user. tenantId/userId now come from the
    // verified claim only; an unverifiable/absent token yields a null (anonymous)
    // context rather than a spoofable one.
    const authHeader = request.headers.get('authorization');
    const payload = await verifyBearerToken(authHeader);

    return {
      prisma, producer,
      tenantId: payload?.tenantId ?? null,
      userId: payload?.sub ?? null,
      jwt: payload ?? null,
    };
  };
}
