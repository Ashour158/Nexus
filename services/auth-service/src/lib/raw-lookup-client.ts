/**
 * The unscoped client for the pre-tenant lookups in the route layer. Registered
 * once at startup; see src/lib/email-scope.ts for why those lookups exist.
 */
import type { AuthPrisma } from '../prisma.js';

let ref: AuthPrisma | null = null;

export function registerRawLookupClient(client: AuthPrisma): void {
  ref = client;
}

export function rawLookupClientForRoutes(fallback: AuthPrisma): AuthPrisma {
  return ref ?? fallback;
}
