/**
 * Service-to-service HTTP calls inside the mesh.
 *
 * Every call carries `x-service-token: INTERNAL_SERVICE_TOKEN` and the tenant it
 * acts for. It never sends an `Authorization` header.
 *
 * Why this exists: `INTERNAL_SERVICE_TOKEN` is a shared secret, not a JWT. Three
 * services were sending it as `Authorization: Bearer ${INTERNAL_SERVICE_TOKEN}`
 * to routes that require an end-user JWT, so every one of those calls was 401'd
 * by the global preHandler in `server.ts`. The callers then treated the 401 as
 * "no data": cadence steps recorded SKIPPED with "no email found" and never sent
 * an email, and analytics-backed reports came back empty and looked healthy.
 *
 * The rules this module enforces so that cannot happen again:
 *   1. Internal calls go to `/api/v1/internal/*` with `x-service-token`. Never a
 *      Bearer header, never to a user-JWT route.
 *   2. A missing `INTERNAL_SERVICE_TOKEN` is an error, not a silent unauthenticated
 *      request. Both sides must be configured with the same value.
 *   3. A non-2xx response throws `InternalServiceError`. The caller decides what a
 *      failure means; it may not be mistaken for "the record has no email".
 */

export type InternalCallMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type InternalServiceErrorCode =
  | 'INTERNAL_TOKEN_MISSING'
  | 'INTERNAL_SERVICE_UNREACHABLE'
  | 'INTERNAL_SERVICE_REJECTED'
  | 'INTERNAL_SERVICE_BAD_RESPONSE';

export class InternalServiceError extends Error {
  readonly code: InternalServiceErrorCode;
  readonly service: string;
  readonly requestPath: string;
  readonly status?: number;

  constructor(
    code: InternalServiceErrorCode,
    service: string,
    requestPath: string,
    message: string,
    status?: number
  ) {
    super(message);
    this.name = 'InternalServiceError';
    this.code = code;
    this.service = service;
    this.requestPath = requestPath;
    this.status = status;
  }
}

export interface InternalCallOptions {
  /** Logical service name, used in error messages ("crm-service"). */
  service: string;
  /** Base URL of the target service, e.g. CRM_SERVICE_URL. */
  baseUrl: string | undefined;
  /** Path beginning with /api/v1/internal/. */
  path: string;
  method?: InternalCallMethod;
  /** Tenant the call acts for; sent as x-tenant-id. */
  tenantId?: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  timeoutMs?: number;
  /** Test seam. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * The shared mesh secret. Throws when unset: an unconfigured token used to mean
 * "send an empty credential and read the 401 as an empty result".
 */
export function internalServiceToken(): string {
  const token = process.env.INTERNAL_SERVICE_TOKEN?.trim();
  if (!token) {
    throw new InternalServiceError(
      'INTERNAL_TOKEN_MISSING',
      'mesh',
      '',
      'INTERNAL_SERVICE_TOKEN is not set. Every service in the mesh must be configured with the same value; without it service-to-service calls cannot be authenticated.'
    );
  }
  return token;
}

/** Headers for an internal call. Never includes `Authorization`. */
export function internalServiceHeaders(tenantId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'x-service-token': internalServiceToken(),
  };
  if (tenantId) headers['x-tenant-id'] = tenantId;
  return headers;
}

function buildUrl(baseUrl: string, path: string, query?: InternalCallOptions['query']): URL {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const relative = path.startsWith('/') ? path.slice(1) : path;
  const url = new URL(relative, base);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

/**
 * Call another service's internal API. Resolves with the parsed JSON body.
 *
 * @throws InternalServiceError when the token is missing, the service cannot be
 *         reached, the response is not JSON, or the status is not 2xx.
 */
export async function callInternalService<T = unknown>(opts: InternalCallOptions): Promise<T> {
  const method: InternalCallMethod = opts.method ?? 'GET';
  if (!opts.path.includes('/internal/')) {
    throw new InternalServiceError(
      'INTERNAL_SERVICE_REJECTED',
      opts.service,
      opts.path,
      `Refusing to send a service token to ${opts.path}: internal calls must target an /internal/ route. A user-JWT route will always reject a service caller.`
    );
  }
  if (!opts.baseUrl) {
    throw new InternalServiceError(
      'INTERNAL_SERVICE_UNREACHABLE',
      opts.service,
      opts.path,
      `${opts.service} has no base URL configured`
    );
  }

  const headers: Record<string, string> = {
    ...internalServiceHeaders(opts.tenantId),
    accept: 'application/json',
  };
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }

  const url = buildUrl(opts.baseUrl, opts.path, opts.query);
  const doFetch = opts.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await doFetch(url.toString(), { ...init, signal: controller.signal });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new InternalServiceError(
      'INTERNAL_SERVICE_UNREACHABLE',
      opts.service,
      opts.path,
      `${opts.service} unreachable at ${url.origin}: ${reason}`
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new InternalServiceError(
      'INTERNAL_SERVICE_REJECTED',
      opts.service,
      opts.path,
      `${opts.service} rejected ${method} ${opts.path}: ${response.status} ${detail.slice(0, 300)}`,
      response.status
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new InternalServiceError(
      'INTERNAL_SERVICE_BAD_RESPONSE',
      opts.service,
      opts.path,
      `${opts.service} returned a non-JSON body for ${method} ${opts.path}`,
      response.status
    );
  }
}
