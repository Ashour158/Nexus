import { CSRF_CLIENT_COOKIE_NAME, CSRF_HEADER_NAME } from './csrf-edge';

// The edge sets a fresh cookie per session. Read it at dispatch, including after
// a refresh, and only forward it to the same-origin API and service proxies.
export function withCsrf(send: typeof fetch): typeof fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return send(input, init);
    const url = new URL(request?.url ?? String(input), window.location.href);
    if (url.origin !== window.location.origin || !/^\/(api|bff)\//.test(url.pathname)) return send(input, init);
    const prefix = CSRF_CLIENT_COOKIE_NAME + '=';
    const token = document.cookie.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
    if (!token) return send(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    if (!headers.has(CSRF_HEADER_NAME)) headers.set(CSRF_HEADER_NAME, token);
    return send(input, { ...init, headers });
  };
}

export function installCsrfFetch() {
  if (typeof window === 'undefined' || !window.fetch) return;
  if ('nexusCsrf' in window.fetch) return;
  window.fetch = Object.assign(withCsrf(window.fetch.bind(window)), { nexusCsrf: true });
}
