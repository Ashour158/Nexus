'use client';

import { useCallback, useEffect, useState } from 'react';
import { useBff } from '@/lib/use-bff';

/**
 * API tokens for the public API.
 *
 * These are the credentials that open /api/v1/ext: scoped to one tenant, hashed
 * at rest, shown once, revocable, and rotatable with a grace window. The routes
 * live in integration-service behind /bff/integration (see next.config.mjs), and
 * require `integrations:manage` for writes and `integrations:read` to list.
 *
 * The plaintext secret exists only in the response of the create or rotate call.
 * Nothing here puts it in a cache, a toast, a URL or a log: the caller holds it
 * in component state for the one render that shows it and then drops it.
 */

export const API_TOKENS_ENDPOINT = '/bff/integration/integrations/api-tokens';

/** Mirrors API_SCOPES in services/integration-service/src/api-tokens/token.ts. */
export const API_TOKEN_SCOPES = [
  'crm:accounts:read',
  'crm:contacts:read',
  'crm:deals:read',
  'crm:leads:read',
  'crm:activities:read',
  'crm:notes:read',
  'crm:tickets:read',
  'crm:custom-objects:read',
  'revenue:products:read',
  'revenue:quotes:read',
  'revenue:orders:read',
  'revenue:invoices:read',
  'revenue:payments:read',
  'revenue:quotes:write',
  'revenue:invoices:write',
  'reports:read',
  'quotes:read',
  'quotes:write',
  'invoices:read',
  'invoices:write',
  'products:read',
  'webhooks:read',
  'webhooks:write',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export interface ApiToken {
  id: string;
  tenantId?: string;
  name: string;
  scopes: string[];
  /** First characters of the token hash, safe to display. */
  tokenPrefix: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  rotatedAt: string | null;
  rotatedFrom?: string | null;
  createdBy?: string | null;
}

export interface CreatedApiToken {
  /** The secret. Shown once, then gone. */
  token: string;
  record: ApiToken;
}

export interface RotatedApiToken extends CreatedApiToken {
  previous: { id: string; rotatedAt: string | null; expiresAt: string | null };
}

export type TokenStatus = 'active' | 'rotated' | 'revoked' | 'expired';

export function tokenStatus(token: ApiToken, now: Date = new Date()): TokenStatus {
  if (token.revokedAt) return 'revoked';
  if (token.expiresAt && new Date(token.expiresAt).getTime() <= now.getTime()) return 'expired';
  if (token.rotatedAt) return 'rotated';
  return 'active';
}

/**
 * Why a list result has the state it has. `forbidden` is deliberately separate
 * from `empty`: a user who lacks the permission and a tenant with no tokens both
 * return zero rows, and an empty table would tell the first user the wrong thing.
 */
export type ApiTokenListState = 'loading' | 'ready' | 'forbidden' | 'error';

export function useApiTokens() {
  const { get } = useBff();
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [state, setState] = useState<ApiTokenListState>('loading');
  const [message, setMessage] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setState('loading');
    setMessage(null);
    const res = await get<ApiToken[]>(API_TOKENS_ENDPOINT);
    if (res.status === 0) {
      setTokens([]);
      setState('error');
      setMessage('Could not reach the API token service.');
      return;
    }
    if (res.status === 401 || res.status === 403) {
      setTokens([]);
      setState('forbidden');
      setMessage(res.error ?? 'You do not have permission to manage API tokens.');
      return;
    }
    if (!res.ok) {
      setTokens([]);
      setState('error');
      setMessage(res.error ?? `Request failed (${res.status})`);
      return;
    }
    setTokens(Array.isArray(res.data) ? res.data : []);
    setState('ready');
  }, [get]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { tokens, state, message, reload };
}

export interface CreateApiTokenInput {
  name: string;
  scopes: string[];
  /** Days until expiry; omitted means no expiry, which the form discourages. */
  expiresInDays?: number;
}

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export function useCreateApiToken() {
  const { post } = useBff();
  return useCallback(
    async (input: CreateApiTokenInput): Promise<Result<CreatedApiToken>> => {
      const res = await post<CreatedApiToken>(API_TOKENS_ENDPOINT, input);
      if (!res.ok || !res.data) return { ok: false, error: res.error ?? 'Could not create the token' };
      return { ok: true, data: res.data };
    },
    [post]
  );
}

export function useRotateApiToken() {
  const { post } = useBff();
  return useCallback(
    async (id: string, graceSeconds: number): Promise<Result<RotatedApiToken>> => {
      const res = await post<RotatedApiToken>(API_TOKENS_ENDPOINT + '/' + id + '/rotate', {
        graceSeconds,
      });
      if (!res.ok || !res.data) return { ok: false, error: res.error ?? 'Could not rotate the token' };
      return { ok: true, data: res.data };
    },
    [post]
  );
}

export function useRevokeApiToken() {
  const { del } = useBff();
  return useCallback(
    async (id: string): Promise<Result<{ id: string }>> => {
      const res = await del<{ id: string }>(API_TOKENS_ENDPOINT + '/' + id);
      if (!res.ok) return { ok: false, error: res.error ?? 'Could not revoke the token' };
      return { ok: true, data: res.data ?? { id } };
    },
    [del]
  );
}
