/// <reference types="@testing-library/jest-dom" />
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// Polyfill ResizeObserver for recharts / other libraries
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock);

// Polyfill matchMedia if missing
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

// Mock Next.js navigation
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/',
  // Settings screens import these directly; without them a page that guards
  // itself crashes on `undefined is not a function` instead of rendering.
  useParams: () => ({}),
  redirect: (url: string) => {
    // Recorded as well as thrown: React rethrows a render error asynchronously,
    // so a test that wants to prove a redirect happened reads the record.
    ((globalThis as { __nextRedirects?: string[] }).__nextRedirects ??= []).push(url);
    throw new Error(`redirect(${url}) called during render`);
  },
  notFound: () => {
    throw new Error('notFound() called during render');
  },
}));

// Mock Zustand stores (reset between tests)
// Must support both hook pattern useAuthStore(selector) and imperative useAuthStore.getState()
vi.mock('@/stores/auth.store', () => {
  const state = {
    accessToken: 'test-token',
    tenantId: 'test-tenant',
    userId: 'test-user',
    roles: ['ADMIN'],
    clearSession: vi.fn(),
    setAccessToken: vi.fn(),
    refreshToken: 'mock-refresh-token',
    // Permission gate used by many pages; default-allow in tests so page bodies
    // (not just the "no access" branch) render for accessibility scanning.
    hasPermission: () => true,
    hasRole: () => true,
    // Settings screens gate admin-only sections on these; a store without them
    // crashes the page with "isAdmin is not a function".
    isAdmin: () => true,
    isSuperAdmin: () => false,
  };
  const useAuthStore = (selector?: (s: typeof state) => unknown) =>
    selector ? selector(state) : state;
  useAuthStore.getState = () => state;
  return { useAuthStore };
});

// MSW is not started here. Starting it in the global setup patched node's http
// client and loaded 400+ lines of handlers for every test file in the app,
// including the twenty that never make a request: that was the largest single
// cost in this project's setup time. A file that needs the shared server calls
// setupMsw() from './msw/setup-msw'.
afterEach(() => {
  cleanup();
});
