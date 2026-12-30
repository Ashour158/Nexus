import axios, { AxiosError, type AxiosInstance, type AxiosRequestConfig } from 'axios';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';

function clearAuthCookie() {
  if (typeof document !== 'undefined') {
    document.cookie = 'nexus_session=;path=/;expires=Thu, 01 Jan 1970 00:00:00 GMT';
    // The raw JWT lives in an HttpOnly cookie (RR-H10) that client JS cannot
    // clear — ask the server to expire it. Fire-and-forget.
    void fetch('/api/auth/session', { method: 'DELETE', keepalive: true }).catch(() => {});
  }
}

/**
 * Thin axios wrapper — Section 39.3.
 *
 * Every service has its own base URL resolved from `NEXT_PUBLIC_*_URL` env
 * vars at build time, with sensible localhost defaults. The CRM client is the
 * default export used by the React Query hooks; the rest are re-exported for
 * consumers that need them (finance, analytics, etc.).
 */

const DEV_BFF_URL = process.env.NODE_ENV === 'development' ? 'http://localhost:3000/api' : undefined;

/**
 * Same-origin BFF fallback for PRODUCTION. A browser can never reach a
 * `localhost:<port>` service URL, so any client whose `NEXT_PUBLIC_*_URL` is
 * unset must default to the same-origin `/bff/<domain>` rewrite (see
 * next.config.mjs) — NOT to localhost. This has bitten prod repeatedly
 * (Leads/Quotes/Cadences/Territories/Recycle Bin "Network Error"); the guard
 * lives here so a forgotten env var degrades to a working same-origin proxy
 * instead of a dead localhost call. Dev behavior is unchanged (localhost /
 * app-api proxies), because the docker-network rewrite hostnames don't resolve
 * outside the compose network.
 */
const IS_PROD = process.env.NODE_ENV === 'production';
const bff = (domain: string, devLocal: string): string =>
  IS_PROD ? `/bff/${domain}` : devLocal;

export const BASE_URLS: Record<string, string> = {
  crm: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  finance: process.env.NEXT_PUBLIC_FINANCE_URL ?? bff('finance', 'http://localhost:3002/api/v1'),
  comms: process.env.NEXT_PUBLIC_COMMS_URL ?? bff('comms', 'http://localhost:3009/api/v1'),
  workflow: process.env.NEXT_PUBLIC_WF_URL ?? bff('workflow', 'http://localhost:3007/api/v1'),
  analytics:
    (DEV_BFF_URL ? `${DEV_BFF_URL}/analytics` : undefined) ??
    process.env.NEXT_PUBLIC_ANALYTICS_URL ??
    bff('analytics', 'http://localhost:3008/api/v1/analytics'),
  auth: process.env.NEXT_PUBLIC_AUTH_URL ?? bff('auth', 'http://localhost:3000/api/v1'),
  notification:
    process.env.NEXT_PUBLIC_NOTIFICATION_SERVICE_URL ??
    (process.env.NODE_ENV === 'development'
      ? 'http://localhost:3000/api/v1'
      : bff('notification', 'http://localhost:3003/api/v1')),
  search: process.env.NEXT_PUBLIC_SEARCH_URL ?? bff('search', 'http://localhost:3006/api/v1/search'),
  storage:
    process.env.NEXT_PUBLIC_STORAGE_URL ?? bff('storage', 'http://localhost:3010/api/v1'),
  integration:
    process.env.NEXT_PUBLIC_INTEGRATION_URL ?? bff('integration', 'http://localhost:3012/api/v1'),
  tickets:
    process.env.NEXT_PUBLIC_TICKET_URL ?? bff('tickets', 'http://localhost:3029/api/v1'),
  campaigns:
    process.env.NEXT_PUBLIC_CAMPAIGN_URL ?? bff('campaign', 'http://localhost:3025/api/v1'),
  // All CRM entities now route through crm-service
  leads: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  accounts: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  notes: process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  // Quotes were consolidated onto finance-service (the :3033 quotes-service is
  // decommissioned); the client rides the finance BFF.
  quotes: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_QUOTES_URL ?? bff('finance', 'http://localhost:3002/api/v1'),
  contacts: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  deals: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  activities: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CRM_URL ?? bff('crm', 'http://localhost:3001/api/v1'),
  cadence: DEV_BFF_URL ?? process.env.NEXT_PUBLIC_CADENCE_URL ?? bff('cadence', 'http://localhost:3018/api/v1'),
  territory: process.env.NEXT_PUBLIC_TERRITORY_URL ?? bff('territory', 'http://localhost:3019/api/v1'),
  planning: process.env.NEXT_PUBLIC_PLANNING_URL ?? bff('planning', 'http://localhost:3020/api/v1'),
  reporting: process.env.NEXT_PUBLIC_REPORTING_URL ?? bff('reporting', 'http://localhost:3021/api/v1'),
  bi:
    (DEV_BFF_URL ? `${DEV_BFF_URL}/bi` : undefined) ??
    process.env.NEXT_PUBLIC_BI_URL ??
    bff('bi', 'http://localhost:3021/api/v1/bi'),
  portal: process.env.NEXT_PUBLIC_PORTAL_URL ?? bff('portal', 'http://localhost:3022'),
  documents: process.env.NEXT_PUBLIC_DOCUMENT_URL ?? bff('documents', 'http://localhost:3016/api/v1'),
  knowledge: process.env.NEXT_PUBLIC_KNOWLEDGE_URL ?? bff('knowledge', 'http://localhost:3023/api/v1'),
  incentive: process.env.NEXT_PUBLIC_INCENTIVE_URL ?? bff('incentive', 'http://localhost:3024/api/v1'),
  data: process.env.NEXT_PUBLIC_DATA_URL ?? bff('data', 'http://localhost:3015/api/v1'),
  customModules:
    DEV_BFF_URL ??
    process.env.NEXT_PUBLIC_METADATA_URL ??
    bff('metadata', 'http://localhost:3004/api/v1'),
  commandCenter:
    (DEV_BFF_URL ? `${DEV_BFF_URL}/command-center` : undefined) ??
    (process.env.NEXT_PUBLIC_WF_URL ? process.env.NEXT_PUBLIC_WF_URL.replace(/\/$/, '') + '/command-center' : undefined) ??
    bff('command-center', 'http://localhost:3007/api/v1/command-center'),
  telephony:
    (DEV_BFF_URL ? `${DEV_BFF_URL}/telephony` : undefined) ??
    (process.env.NEXT_PUBLIC_COMMS_URL ? process.env.NEXT_PUBLIC_COMMS_URL.replace(/\/$/, '') + '/telephony' : undefined) ??
    bff('telephony', 'http://localhost:3009/api/v1/telephony'),
};

interface ApiErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

function isApiError(body: unknown): body is ApiErrorEnvelope {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { success?: unknown }).success === false
  );
}

/**
 * Single-flight guard for the cookie-backed token refresh. Refresh tokens
 * rotate server-side, so parallel refreshes would invalidate one another —
 * every 401 waits on this one promise instead.
 */
let refreshPromise: Promise<boolean> | null = null;

class AccountSessionChanged extends Error {}

function createApiClient(baseURL: string, customModules = false): AxiosInstance {
  const client = axios.create({ baseURL, timeout: 30_000 });

  client.interceptors.request.use((config) => {
    const bound = (config as RequestOptions).accountWriter;
    if (bound) {
      const session = useAuthStore.getState();
      if (session.userId !== bound.userId || session.tenantId !== bound.tenantId) {
        throw new AccountSessionChanged('Session changed before the account update.');
      }
    }
    const token = useAuthStore.getState().accessToken;
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    // CSRF protection: double-submit cookie pattern.
    // Backend sets 'csrf_token' (httpOnly) + 'csrf_token_client' (JS-readable).
    const csrfToken = document.cookie
      .split('; ')
      .find((row) => row.startsWith('csrf_token_client='))
      ?.split('=')[1];
    if (csrfToken) {
      config.headers['x-csrf-token'] = csrfToken;
    }
    return config;
  });

  client.interceptors.response.use(
    (response) => response,
    async (error: AxiosError<ApiErrorEnvelope>) => {
      if (error instanceof AccountSessionChanged) return Promise.reject(error);
      const status = error.response?.status;
      const body = error.response?.data;
      const originalRequest = error.config;

      const canReplay = !(originalRequest as RequestOptions | undefined)?.accountWriter;
      if (canReplay && status === 401 && originalRequest && !(originalRequest as { _retried?: boolean })._retried) {
        // Refresh through the SERVER-SIDE cookie endpoint, not the in-memory
        // refresh token: after a reload the store is empty by design, so the
        // old in-memory path could never recover and the ~15m access token
        // simply died mid-session. `/api/auth/session/refresh` reads the
        // HttpOnly refresh cookie and rotates both cookies server-side.
        //
        // Refresh tokens rotate, so this MUST be single-flight — concurrent
        // refreshes would invalidate each other and log the user out.
        try {
          if (!refreshPromise) {
            refreshPromise = axios
              .post<{ success: boolean }>('/api/auth/session/refresh', {})
              .then(() => true)
              .finally(() => {
                refreshPromise = null;
              });
          }
          await refreshPromise;
          // Mark so a still-401 response can't loop forever.
          (originalRequest as { _retried?: boolean })._retried = true;
          // No Authorization header is set here on purpose: middleware attaches
          // the freshly-rotated cookie token when proxying the retry.
          return client.request(originalRequest);
        } catch (refreshError) {
          // Preserve the session during an outage. Only a rejected refresh
          // proves the credentials are no longer usable.
          if (axios.isAxiosError(refreshError) && refreshError.response?.status === 401) {
            const redirect = typeof window !== 'undefined' && useAuthStore.getState().userId &&
              !window.location.pathname.startsWith('/login') ? window.location.pathname + window.location.search : '';
            if (redirect) window.dispatchEvent(new Event('nexus:session-expired'));
            useAuthStore.getState().clearSession();
            clearAuthCookie();
            if (redirect) window.location.replace('/login?expired=1&redirect=' + encodeURIComponent(redirect));
          }
        }
      }

      // Throttled: back off once and retry rather than surfacing a generic
      // failure toast. Bounded to a single retry (via the same `_retried` flag)
      // so a sustained throttle still reports honestly instead of hammering.
      if (canReplay && status === 429 && originalRequest && !(originalRequest as { _retried?: boolean })._retried) {
        const header = Number(error.response?.headers?.['retry-after']);
        // `Retry-After` is in SECONDS. Clamp: a missing/absurd value must not
        // hang the request for minutes behind an un-cancellable timer.
        const waitMs = Math.min(Number.isFinite(header) && header > 0 ? header * 1000 : 1000, 5000);
        (originalRequest as { _retried?: boolean })._retried = true;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        return client.request(originalRequest);
      }

      const ref = error.response?.headers?.['x-request-id'] ??
        (body as { error?: { requestId?: unknown } } | undefined)?.error?.requestId;
      const details = body as { message?: unknown; code?: string; error?: { code?: string } } | undefined;
      if ((details?.code ?? details?.error?.code) === 'PROVIDER_DISABLED') {
        error.code = 'PROVIDER_DISABLED';
        error.message = 'External providers are disabled for this workspace.';
        return Promise.reject(error);
      }
      const message = (details?.code ?? details?.error?.code) === 'PLAN_LIMIT_REACHED' ?
        'Your workspace has reached its plan limit. Free capacity or contact your billing admin.' :
        status === 401 ? 'Your session expired. Sign in again.' :
        !status || status >= 500 ? 'This service is temporarily unavailable. Check whether the change was saved before retrying.' :
        isApiError(body) ? body.error.message :
        // Metadata dependency guards use Fastify's flat 422 response.
        customModules && status === 422 && typeof details?.message === 'string' &&
          details.message.startsWith('Cannot change ') ? details.message :
        status === 403 ? 'You do not have permission for this action.' :
        status === 422 ? 'Check the required fields and try again.' : 'The request could not be completed.';
      error.message = message + (typeof ref === 'string' && /^[a-zA-Z0-9._-]{1,96}$/.test(ref) ? ' Reference ' + ref : '');
      const optionalAccount = (originalRequest as RequestOptions | undefined)?.quietAccessDenied;
      // Account edits render a verified outcome inline. A network failure may
      // still resolve to a confirmed edit after a fresh read.
      if (canReplay && (!optionalAccount || (status !== 403 && status !== 404))) {
        notify.error('Request failed', error.message);
      }

      return Promise.reject(error);
    }
  );

  return client;
}

interface RequestOptions extends AxiosRequestConfig {
  accountWriter?: { userId: string; tenantId: string };
  quietAccessDenied?: boolean;
  params?: Record<string, unknown>;
}

/** Unwraps the `{ success, data }` envelope; throws on `success: false`. */
async function unwrap<T>(promise: Promise<{ data: ApiEnvelope<T> }>): Promise<T> {
  const res = await promise;
  const body = res.data;
  if (isApiError(body)) {
    const e = new Error(body.error.message);
    (e as Error & { code?: string }).code = body.error.code;
    throw e;
  }
  return body.data;
}

/** Creates a typed facade around an axios client for a specific service. */
function makeTypedClient(instance: AxiosInstance) {
  return {
    // Ticket lists put pagination beside data. Preserve the envelope for all-page readers.
    async getListPage<T>(url: string, options?: RequestOptions) {
      const { data: body } = await instance.get<{
        success: boolean; data: T[]; total: number; limit: number; page: number;
      }>(url, options);
      const { data, total, limit, page } = body;
      if (!body.success || !Array.isArray(data) || !Number.isSafeInteger(total) || total < 0 ||
          !Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(page) || page < 1) {
        throw new Error('Incomplete list response');
      }
      const totalPages = Math.ceil(total / limit);
      return { data, total, limit, page, totalPages, hasNextPage: page < totalPages, hasPrevPage: page > 1 };
    },
    get<T>(url: string, options?: RequestOptions): Promise<T> {
      return unwrap<T>(instance.get<ApiEnvelope<T>>(url, options));
    },
    post<T>(url: string, data?: unknown, options?: RequestOptions): Promise<T> {
      return unwrap<T>(instance.post<ApiEnvelope<T>>(url, data, options));
    },
    patch<T>(url: string, data?: unknown, options?: RequestOptions): Promise<T> {
      return unwrap<T>(instance.patch<ApiEnvelope<T>>(url, data, options));
    },
    put<T>(url: string, data?: unknown, options?: RequestOptions): Promise<T> {
      return unwrap<T>(instance.put<ApiEnvelope<T>>(url, data, options));
    },
    delete<T>(url: string, options?: RequestOptions): Promise<T> {
      return unwrap<T>(instance.delete<ApiEnvelope<T>>(url, options));
    },
  };
}

// Account edits may be routed for review. Preserve the 202 receipt, which
// has no data property, instead of unwrapping it as an empty saved account.
const accountClient = createApiClient(BASE_URLS.accounts);
export const apiClients = {
  billingRegister: makeTypedClient(createApiClient(bff('billing','http://localhost:3011/api/v1'))),
  crm: makeTypedClient(createApiClient(BASE_URLS.crm)),
  finance: makeTypedClient(createApiClient(BASE_URLS.finance)),
  comms: makeTypedClient(createApiClient(BASE_URLS.comms)),
  workflow: makeTypedClient(createApiClient(BASE_URLS.workflow)),
  analytics: makeTypedClient(createApiClient(BASE_URLS.analytics)),
  auth: makeTypedClient(createApiClient(BASE_URLS.auth)),
  notification: makeTypedClient(createApiClient(BASE_URLS.notification)),
  search: makeTypedClient(createApiClient(BASE_URLS.search)),
  storage: makeTypedClient(createApiClient(BASE_URLS.storage)),
  integration: makeTypedClient(createApiClient(BASE_URLS.integration)),
  campaigns: makeTypedClient(createApiClient(BASE_URLS.campaigns)),
  tickets: makeTypedClient(createApiClient(BASE_URLS.tickets)),
  leads: makeTypedClient(createApiClient(BASE_URLS.leads)),
  accounts: {
    ...makeTypedClient(accountClient),
    async update(id: string, data: unknown, revision: string, writer: { userId: string; tenantId: string }) {
      const options: RequestOptions = {
        accountWriter: writer, headers: { 'If-Match': JSON.stringify(revision) },
      };
      const response = await accountClient.patch<{
        success: boolean; data?: import('@nexus/shared-types').Account;
        requiresReview?: boolean; pendingChangeId?: string;
      }>(`/accounts/${encodeURIComponent(id)}`, data, options);
      const body = response.data;
      if (response.status === 202) {
        return body?.success && body.requiresReview && body.pendingChangeId ? 'review' as const : undefined;
      }
      return body?.success ? body.data : undefined;
    },
  },
  notes: makeTypedClient(createApiClient(BASE_URLS.notes)),
  quotes: makeTypedClient(createApiClient(BASE_URLS.quotes)),
  contacts: makeTypedClient(createApiClient(BASE_URLS.contacts)),
  deals: makeTypedClient(createApiClient(BASE_URLS.deals)),
  activities: makeTypedClient(createApiClient(BASE_URLS.activities)),
  cadence: makeTypedClient(createApiClient(BASE_URLS.cadence)),
  territory: makeTypedClient(createApiClient(BASE_URLS.territory)),
  planning: makeTypedClient(createApiClient(BASE_URLS.planning)),
  reporting: makeTypedClient(createApiClient(BASE_URLS.reporting)),
  bi: makeTypedClient(createApiClient(BASE_URLS.bi)),
  portal: makeTypedClient(createApiClient(BASE_URLS.portal)),
  knowledge: makeTypedClient(createApiClient(BASE_URLS.knowledge)),
  incentive: makeTypedClient(createApiClient(BASE_URLS.incentive)),
  data: makeTypedClient(createApiClient(BASE_URLS.data)),
  customModules: makeTypedClient(createApiClient(BASE_URLS.customModules, true)),
  commandCenter: makeTypedClient(createApiClient(BASE_URLS.commandCenter)),
  telephony: makeTypedClient(createApiClient(BASE_URLS.telephony)),
};

/** Default CRM-scoped client — the one consumed by `hooks/use-deals.ts`. */
export const api = apiClients.crm;

export type ApiClient = typeof api;
