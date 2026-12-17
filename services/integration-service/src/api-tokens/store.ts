import type { ApiTokenRecord } from './token.js';
import { mintToken, tokenLookupPrefix, hashToken } from './token.js';

/**
 * Storage for API tokens.
 *
 * The store is an interface so the public API can be exercised without Postgres:
 * production uses `createPrismaApiTokenStore`, tests use
 * `createInMemoryApiTokenStore`. Both behave the same way about hashing, lookup
 * by prefix, and last-used bookkeeping.
 */
export interface StoredApiToken extends ApiTokenRecord {
  /** SHA-256 of the plaintext token. Never leaves the store. */
  tokenHash: string;
}

export interface ApiTokenStore {
  /** Find a live candidate row by the hash prefix; returns the hash for comparison. */
  findByToken(token: string): Promise<StoredApiToken | null>;
  create(input: {
    tenantId: string;
    name: string;
    scopes: string[];
    expiresAt?: Date | null;
    createdBy?: string | null;
  }): Promise<{ record: ApiTokenRecord; token: string }>;
  list(tenantId: string): Promise<ApiTokenRecord[]>;
  revoke(tenantId: string, id: string, revokedBy?: string | null): Promise<ApiTokenRecord | null>;
  markUsed(tenantId: string, id: string, at?: Date): Promise<void>;
  /**
   * Issue a replacement for a token. The old secret keeps working for
   * `graceSeconds` and then stops, so a caller can deploy the new one without a
   * window where both are dead. The new plaintext is returned once.
   */
  rotate(
    tenantId: string,
    id: string,
    options?: { graceSeconds?: number; rotatedBy?: string | null; now?: () => Date }
  ): Promise<{ record: ApiTokenRecord; token: string; previous: ApiTokenRecord } | null>;
}

function publicRecord(row: StoredApiToken): ApiTokenRecord {
  const { tokenHash: _hash, ...rest } = row;
  return rest;
}

/**
 * In-memory store. Used by tests and by the `--dry-run` verification mode; it is
 * intentionally not used by the running service.
 */
export function createInMemoryApiTokenStore(): ApiTokenStore & {
  /** Test helper: the rows as stored (with hashes). */
  rows(): StoredApiToken[];
} {
  const rows: StoredApiToken[] = [];
  let counter = 0;

  return {
    rows() {
      return rows.map((row) => ({ ...row }));
    },

    async findByToken(token: string) {
      const hash = hashToken(token);
      const prefix = tokenLookupPrefix(hash);
      return rows.find((row) => row.tokenPrefix === prefix && row.tokenHash === hash) ?? null;
    },

    async create(input) {
      counter += 1;
      const minted = mintToken();
      const record: StoredApiToken = {
        id: 'tok_' + counter,
        tenantId: input.tenantId,
        name: input.name,
        scopes: input.scopes,
        tokenPrefix: minted.tokenPrefix,
        tokenHash: minted.tokenHash,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        lastUsedAt: null,
        createdBy: input.createdBy ?? null,
      };
      rows.push(record);
      return { record: publicRecord(record), token: minted.token };
    },

    async list(tenantId: string) {
      return rows.filter((row) => row.tenantId === tenantId).map(publicRecord);
    },

    async revoke(tenantId: string, id: string, revokedBy?: string | null) {
      const row = rows.find((candidate) => candidate.id === id && candidate.tenantId === tenantId);
      if (!row) return null;
      row.revokedAt = row.revokedAt ?? new Date();
      if (revokedBy) row.createdBy = row.createdBy;
      return publicRecord(row);
    },

    async markUsed(tenantId: string, id: string, at = new Date()) {
      const row = rows.find((candidate) => candidate.id === id);
      if (row?.tenantId === tenantId) row.lastUsedAt = at;
    },

    async rotate(tenantId, id, options = {}) {
      const now = options.now ?? (() => new Date());
      const row = rows.find((candidate) => candidate.id === id && candidate.tenantId === tenantId);
      if (!row || row.revokedAt) return null;
      const graceSeconds = Math.max(0, options.graceSeconds ?? 3600);
      const retiredAt = new Date(now().getTime() + graceSeconds * 1000);
      // The old secret stops at the end of the grace window.
      row.rotatedAt = now();
      row.expiresAt = row.expiresAt && row.expiresAt < retiredAt ? row.expiresAt : retiredAt;
      counter += 1;
      const minted = mintToken();
      const replacement: StoredApiToken = {
        id: 'tok_' + counter,
        tenantId: row.tenantId,
        name: row.name,
        scopes: [...row.scopes],
        tokenPrefix: minted.tokenPrefix,
        tokenHash: minted.tokenHash,
        expiresAt: row.expiresAt && row.expiresAt > retiredAt ? row.expiresAt : null,
        revokedAt: null,
        lastUsedAt: null,
        rotatedAt: null,
        rotatedFrom: row.id,
        createdBy: options.rotatedBy ?? row.createdBy ?? null,
      };
      rows.push(replacement);
      return { record: publicRecord(replacement), token: minted.token, previous: publicRecord(row) };
    },
  };
}

/**
 * Prisma-backed store. `raw` is the unscoped client: token lookup happens before
 * a tenant is known, so the tenant-scoped extension cannot be used here. The
 * row's own `tenantId` then becomes the tenant for the rest of the request.
 */
export const API_TOKEN_HASH_SETTING = 'app.integration_api_token_hash';

export function createPrismaApiTokenStore(raw: {
  apiToken: {
    findFirst: (args: unknown) => Promise<Record<string, unknown> | null>;
    findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
    create: (args: unknown) => Promise<Record<string, unknown>>;
    update: (args: unknown) => Promise<Record<string, unknown>>;
    updateMany: (args: unknown) => Promise<{ count: number }>;
  };
}, pinClient?: { $transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T> }): ApiTokenStore {
  const map = (row: Record<string, unknown>): StoredApiToken => ({
    id: String(row.id),
    tenantId: String(row.tenantId),
    name: String(row.name),
    scopes: Array.isArray(row.scopes) ? (row.scopes as string[]) : [],
    tokenPrefix: String(row.tokenPrefix),
    tokenHash: String(row.tokenHash),
    expiresAt: (row.expiresAt as Date | null) ?? null,
    revokedAt: (row.revokedAt as Date | null) ?? null,
    lastUsedAt: (row.lastUsedAt as Date | null) ?? null,
    rotatedAt: (row.rotatedAt as Date | null) ?? null,
    rotatedFrom: (row.rotatedFrom as string | null) ?? null,
    createdBy: (row.createdBy as string | null) ?? null,
  });

  return {
    async findByToken(token: string) {
      const hash = hashToken(token);
      // The public API has no tenant: this lookup is what discovers one. It runs inside
      // a pin - a transaction that binds the token hash, which the read-only policy on
      // "ApiToken" admits and nothing else (prisma/migrations/
      // 20261212200000_public_surface_policies). The row carries the tenant, and the
      // guard seeds the request scope with it.
      if (pinClient) {
        return pinClient.$transaction(async (tx: any) => {
          await tx.$queryRawUnsafe('SELECT set_config($1, $2, true)', API_TOKEN_HASH_SETTING, hash);
          const pinned = await tx.apiToken.findFirst({
            where: { tokenHash: hash, tokenPrefix: tokenLookupPrefix(hash) },
          });
          return pinned ? map(pinned as Record<string, unknown>) : null;
        });
      }
      const row = await raw.apiToken.findFirst({
        where: { tokenHash: hash, tokenPrefix: tokenLookupPrefix(hash) },
      });
      return row ? map(row) : null;
    },

    async create(input) {
      const minted = mintToken();
      const row = await raw.apiToken.create({
        data: {
          tenantId: input.tenantId,
          name: input.name,
          scopes: input.scopes,
          tokenPrefix: minted.tokenPrefix,
          tokenHash: minted.tokenHash,
          expiresAt: input.expiresAt ?? null,
          createdBy: input.createdBy ?? null,
        },
      });
      return { record: publicRecord(map(row)), token: minted.token };
    },

    async list(tenantId: string) {
      const rows = await raw.apiToken.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
      });
      return rows.map((row) => publicRecord(map(row)));
    },

    async revoke(tenantId: string, id: string) {
      const existing = await raw.apiToken.findFirst({ where: { id, tenantId } });
      if (!existing) return null;
      const row = await raw.apiToken.update({
        where: { id },
        data: { revokedAt: new Date() },
      });
      return publicRecord(map(row));
    },

    async markUsed(tenantId: string, id: string, at = new Date()) {
      // Best-effort bookkeeping: a failed update must not fail the request.
      await raw.apiToken.updateMany({ where: { tenantId, id }, data: { lastUsedAt: at } });
    },

    async rotate(tenantId, id, options = {}) {
      const now = options.now ?? (() => new Date());
      const existing = await raw.apiToken.findFirst({ where: { id, tenantId } });
      if (!existing || existing.revokedAt || existing.oauthClientId) return null;
      const graceSeconds = Math.max(0, options.graceSeconds ?? 3600);
      const retiredAt = new Date(now().getTime() + graceSeconds * 1000);
      const currentExpiry = (existing.expiresAt as Date | null) ?? null;
      const previousExpiry = currentExpiry && currentExpiry < retiredAt ? currentExpiry : retiredAt;

      const previous = await raw.apiToken.update({
        where: { id },
        data: { rotatedAt: now(), expiresAt: previousExpiry },
      });

      const minted = mintToken();
      const created = await raw.apiToken.create({
        data: {
          tenantId,
          name: String(existing.name),
          scopes: Array.isArray(existing.scopes) ? (existing.scopes as string[]) : [],
          tokenPrefix: minted.tokenPrefix,
          tokenHash: minted.tokenHash,
          expiresAt: currentExpiry && currentExpiry > retiredAt ? currentExpiry : null,
          rotatedFrom: id,
          createdBy: options.rotatedBy ?? (existing.createdBy as string | null) ?? null,
        },
      });

      return { record: publicRecord(map(created)), token: minted.token, previous: publicRecord(map(previous)) };
    },
  };
}
