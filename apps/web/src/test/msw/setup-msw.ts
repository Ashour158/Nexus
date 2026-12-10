import { afterAll, afterEach, beforeAll } from 'vitest';
import { server } from './server';

/**
 * Start the shared MSW server for this file.
 *
 * Not named useMsw on purpose: it registers vitest hooks, not React hooks, and
 * the `use` prefix made react-hooks/rules-of-hooks reject every call site at
 * module scope. Call it at the top level of a test file. Files that do not call
 * it never load the handlers or patch the http client, which is most of them.
 */
export function setupMsw(): void {
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
}
