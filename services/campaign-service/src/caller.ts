import { AsyncLocalStorage } from 'node:async_hooks';

// CRM and workflow routes enforce the requesting user's permissions and field visibility.
export const caller = new AsyncLocalStorage<string | undefined>();
export function authorization(): string {
  const header = caller.getStore();
  if (!header) throw new Error('User authorization required');
  return header;
}
