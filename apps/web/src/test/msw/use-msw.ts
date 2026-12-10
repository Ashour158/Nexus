import { afterAll, afterEach, beforeAll } from 'vitest';
import { server } from './server';

/**
 * Opt in to the shared MSW server.
 *
 * Call it at the top level of a test file. Files that do not call it never load
 * the handlers or patch the http client, which is most of them.
 */
export function useMsw(): void {
  beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());
}
