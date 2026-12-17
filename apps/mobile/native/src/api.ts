export interface Workspace { tenantId: string; name: string; slug: string }
interface Tokens { accessToken: string; refreshToken: string; mustChangePassword?: boolean }
export interface Session extends Tokens {
  workspace: Workspace;
  userId: string;
  email: string;
  baseUrl: string;
  expiresAt: number;
}
export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}
export interface Vault {
  read(): Promise<Session | null>;
  write(value: Session | null): Promise<void>;
}

export function apiOrigin(raw: string, development = false) {
  let url: URL;
  try { url = new URL(raw); } catch { throw Error('Set EXPO_PUBLIC_API_URL to your Nexus gateway.'); }
  const local = ['localhost', '127.0.0.1', '10.0.2.2'].includes(url.hostname);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
      !(url.protocol === 'https:' || (development && local && url.protocol === 'http:'))) {
    throw Error('Use an HTTPS gateway origin without a path.');
  }
  return url.origin;
}

// Only interpret claims returned by the configured auth service. Access decisions
// stay server-side. A rotated credential cannot change the local queue owner.
function bind(tokens: Tokens, workspace: Workspace, baseUrl: string, previous?: Session): Session {
  if (tokens.mustChangePassword) throw Error('Change your temporary password in Nexus web first.');
  const encoded = tokens.accessToken?.split('.')[1];
  if (!encoded || !tokens.refreshToken) throw Error('The server did not return a session.');
  const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(encoded.length / 4) * 4, '='));
  const claims = JSON.parse(decodeURIComponent(Array.from(binary, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('')));
  if (!claims.sub || !claims.email || claims.tenantId !== workspace.tenantId ||
      (previous && previous.userId !== claims.sub) || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
    throw Error('The session does not match this workspace. Sign in again.');
  }
  return { workspace, baseUrl, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
    userId: claims.sub, expiresAt: claims.exp * 1000, email: claims.email };
}

class RequestFailure extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function sessions(vault: Vault, origin: () => string) {
  let current: Session | null = null;
  let generation = 0;
  let rotation: Promise<Session> | undefined;
  let persist = Promise.resolve();
  const save = (value: Session | null) => {
    persist = persist.catch(() => undefined).then(() => vault.write(value));
    return persist;
  };
  async function request<T>(path: string, body?: unknown, bearer?: string): Promise<T> {
    if (!path.startsWith('/api/v1/') || path.includes('\\')) throw Error('Invalid API path.');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(origin() + path, {
        method: body === undefined ? 'GET' : 'POST', credentials: 'omit', signal: controller.signal,
        headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.success === false) {
        throw new RequestFailure(response.status, result?.error?.message || 'Nexus could not complete this request.');
      }
      return result as T;
    } finally { clearTimeout(timer); }
  }
  async function accept(tokens: Tokens, workspace: Workspace, epoch: number, previous?: Session) {
    const next = bind(tokens, workspace, origin(), previous);
    if (epoch !== generation) throw Error('Workspace changed.');
    await save(next);
    if (epoch !== generation) throw Error('Workspace changed.');
    current = next;
    return next;
  }
  async function restore() {
    const epoch = generation;
    const stored = await vault.read();
    if (epoch === generation) current = stored && stored.baseUrl === origin() ? stored : null;
    return current;
  }
  async function access(force = false) {
    const active = current;
    if (!active) throw Error('Sign in to Nexus.');
    if (!force && active.expiresAt > Date.now() + 60000) return active;
    if (!rotation) {
      const epoch = generation;
      rotation = request<{ data: Tokens }>('/api/v1/auth/refresh', { refreshToken: active.refreshToken })
        .then(result => accept(result.data, active.workspace, epoch, active))
        .finally(() => { if (epoch === generation) rotation = undefined; });
    }
    return rotation;
  }
  return {
    restore, access,
    async workspaces(email: string) {
      const res = await request<{ data: { workspaces: Workspace[] } }>('/api/v1/auth/workspaces?email=' + encodeURIComponent(email.trim()));
      return res.data.workspaces;
    },
    async login(workspace: Workspace, email: string, password: string) {
      const epoch = generation;
      const { data } = await request<{ data: Tokens & { mfaRequired?: boolean; mfaToken?: string } }>(
        '/api/v1/auth/login', { workspaceSlug: workspace.slug, email: email.trim(), password });
      if (data.mfaRequired && data.mfaToken) return { challenge: data.mfaToken };
      return { session: await accept(data, workspace, epoch) };
    },
    async verify(workspace: Workspace, mfaToken: string, code: string) {
      const epoch = generation;
      const result = await request<{ data: Tokens }>('/api/v1/auth/mfa/verify', { mfaToken, code: code.trim() });
      return accept(result.data, workspace, epoch);
    },
    async logout() {
      const prior = current;
      generation++; current = null; rotation = undefined;
      await save(null);
      if (prior) void request('/api/v1/auth/logout', { refreshToken: prior.refreshToken }, prior.accessToken).catch(() => undefined);
    },
    client(): ApiClient {
      const epoch = generation;
      const read = async <T,>(path: string, body?: unknown): Promise<T> => {
        if (epoch !== generation) throw Error('Workspace changed.');
        const active = await access();
        try { return await request<T>(path, body, active.accessToken); }
        catch (e) {
          if (!(e instanceof RequestFailure) || e.status !== 401 || epoch !== generation || body !== undefined) throw e;
          const next = await access(current === active);
          return request<T>(path, undefined, next.accessToken);
        }
      };
      return { get: path => read(path), post: (path, body) => read(path, body) };
    },
  };
}
