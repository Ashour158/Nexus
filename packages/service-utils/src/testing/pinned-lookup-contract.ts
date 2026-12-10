/**
 * The contract every token pin has to satisfy, in one place.
 *
 * d754e4a made the tenant-scoped client refuse to open a transaction with no
 * tenant in scope. Four public surfaces were reading their pin through that
 * client, and every one of their tests still passed, because no test asserted
 * the contract itself. This helper does.
 *
 * A pin runs on the RAW client: a pin transaction has no tenant to bind, so the
 * scoped client would refuse it. The pair of assertions below is the whole rule -
 * the raw client returns the row the pin names, and the same lookup through the
 * scoped client is refused. Wire a pin to the scoped client and this fails.
 */
import { expect } from 'vitest';
import { createTenantScopedClient } from '../tenant-scope.js';

export interface PinContract {
  /** The pin under test, for failure messages: e.g. portal_token_pin. */
  label: string;
  /** The client the application hands the pin. It must be the raw client. */
  pinClient: unknown;
  /** The pinned lookup, called the way the route calls it. */
  lookup: (client: any) => Promise<{ id: string } | null>;
  /** The id of the row the pin names. */
  expectedId: string;
}

export async function expectPinContract(contract: PinContract): Promise<void> {
  let row: { id: string } | null = null;
  let error: unknown = null;
  try {
    row = await contract.lookup(contract.pinClient);
  } catch (err) {
    error = err;
  }
  if (error) {
    throw new Error(
      `${contract.label}: the pinned lookup threw with no tenant in scope. A pin must run on the ` +
        `RAW client, because a pin transaction has no tenant to bind and the tenant-scoped client ` +
        `refuses to open one. This is the d754e4a regression. Original error: ${
          (error as Error).message
        }`
    );
  }
  expect(row, `${contract.label}: the pin returned no row for the id it names`).not.toBeNull();
  expect(row!.id).toBe(contract.expectedId);

  // The other half of the rule, asserted so the contrast is executable: the same
  // lookup through the tenant-scoped client is refused, which is why the pin
  // cannot be wired to it.
  const scoped = createTenantScopedClient(contract.pinClient as object);
  await expect(contract.lookup(scoped)).rejects.toThrow(/no tenant in scope/);
}
