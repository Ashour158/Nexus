export * from './export-labels.js';
export * from './sales-calendar.js';
export * from './prisma-client.js';
export * from './server.js';
export * from './setup-audit.js';
export * from './reference-repair.js';
export * from './provider-policy.js';
export * from './http-client.js';
export * from './resilience.js';
export * from './tracing.js';
export * from './db.js';
export * from './cache.js';
export * from './cqrs.js';
export * from './prisma-tenant.js';
export * from './ambient-transaction.js';
export * from './request-context.js';
export * from './redis.js';
export * from './user-access.js';
export * from './health.js';
export * from './effect-probes.js';
export * from './env.js';
export * from './rbac.js';
export * from './entitlement.js';
export * from './commercial-access.js';
export * from './errors.js';
export * from './validation.js';
export * from './swagger.js';
export * from './graphql.js';
export * from './verify-token.js';
export * from './coding-client.js';
export * from './rule-engine.js';
export * from './route-authorization.js';
export * from './audit-trail.js';
export * from './input-guard.js';

// Tenant-scoped database access for services running with RLS enforced.
export {
  RLS_SETTINGS,
  buildTenantSessionSql,
  createTenantScopedClient,
  currentTenantScope,
  isTenantScopedClient,
  enterTenantScope,
  requestTenantScopeHook,
  runInTenantScope,
  tenantScopeMiddleware,
  type TenantScope,
  type TenantScopedClient,
  type TenantScopedClientOptions,
  type UnscopedClient,
  withPinnedSetting,
  rawClientOf,
} from './tenant-scope.js';

// The one way a sweep reads across tenants: a role-bound client with a required
// purpose and a startup grant check. Branded, so it cannot be passed where a
// tenant-scoped client is expected.
export {
  SweepRun,
  isClean,
  type SweepStatus,
  type SweepCapability,
  type SweepOutcome,
} from './sweep-result.js';

// Service-to-service calls. These go to /api/v1/internal/* with x-service-token
// rather than minting a user JWT, so they cannot launder permissions no human
// granted; see internal-client.ts.
export * from './internal-client.js';

// The one place INTERNAL_SERVICE_TOKEN is compared. Every service's internal-route gate
// delegates here; scripts/check-internal-token-compare.mjs fails the build if a comparison
// is written anywhere else.
export {
  INTERNAL_SERVICE_TOKEN_HEADER,
  currentInternalServiceToken,
  internalServiceTokenCandidates,
  verifyInternalServiceToken,
} from './internal-service-token.js';

// Tenant-scoped capability tokens for the mesh, and the policy table that says
// which service may ask which other service for what. See mesh-capability.ts for
// the defect the shared secret leaves open and mesh-capability-policy.ts for why
// the table defaults to nothing.
export {
  MESH_CAPABILITY_HEADER,
  MeshCapabilityError,
  meshInternalAuthTotal,
  meshKeysetFile,
  meshKeysetUrl,
  recordMeshInternalAuth,
  verifyMeshCapabilityToken,
  type MeshAuthBranch,
  type MeshCapabilityErrorCode,
  type MeshPrincipal,
  type MeshVerifyOptions,
} from './mesh-capability.js';
export {
  DEFAULT_MESH_TOKEN_TTL_SECONDS,
  clearMeshMinterCaches,
  createMeshTokenMinter,
  loadMeshPrivateKeyPem,
  mintMeshCapabilityToken,
  resolveLocalJwksPublicKey,
  type CachedMeshMinterOptions,
  type MeshMintOptions,
} from './mesh-minter.js';
export {
  MESH_CAPABILITY_POLICY,
  normalizeMeshPath,
  resolveMeshCapability,
  type MeshCapabilityEntry,
} from './mesh-capability-policy.js';

// A dependency a service cannot do without, and the deadline after which it
// serves anyway. See startup-deadline.ts for the crash loop this prevents.
export {
  connectWithDeadline,
  type ConnectWithDeadlineHandle,
  type ConnectWithDeadlineOptions,
  type StartupDeadlineLogger,
  type StartupDeadlineState,
} from './startup-deadline.js';

export { provisionTenantTable } from './testing/tenant-isolation-db.js';
export type { ProvisionTenantTableOptions } from './testing/tenant-isolation-db.js';
export * from './graphql-principal.js';
export { currentDeskSeats } from './desk-seats.js';
