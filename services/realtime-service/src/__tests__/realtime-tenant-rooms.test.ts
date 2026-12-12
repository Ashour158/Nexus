import { describe, expect, it, vi } from 'vitest';
import { accountRoom, contactRoom } from '../socket/rooms.js';
import { registerContactSocketHandlers } from '../socket/handlers/contact.handler.js';
import { registerAccountSocketHandlers } from '../socket/handlers/account.handler.js';

/**
 * The invariant: the rooms a tenant-A socket can join and the rooms a tenant-B event is
 * emitted to are disjoint sets. Before contact/account rooms carried the tenant, both
 * sides used `contact:<id>` / `account:<id>`, so a socket authenticated for tenant A
 * that subscribed to a tenant B contact id was in the same room the tenant B event was
 * fanned out to, and received it.
 */

type Handler = (payload: unknown) => void;

function fakeSocket(tenantId: string) {
  const handlers = new Map<string, Handler>();
  const joined: string[] = [];
  const socket = {
    data: { user: { tenantId, userId: 'user-1', permissions: [] } },
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    join: (room: string) => joined.push(room),
    leave: (room: string) => {
      const at = joined.indexOf(room);
      if (at >= 0) joined.splice(at, 1);
    },
    emit: vi.fn(),
  };
  return { socket, handlers, joined };
}

describe('realtime record rooms are tenant-scoped', () => {
  it('names the same record differently in two tenants', () => {
    expect(contactRoom('tenant-a', 'contact-1')).not.toBe(contactRoom('tenant-b', 'contact-1'));
    expect(accountRoom('tenant-a', 'account-1')).not.toBe(accountRoom('tenant-b', 'account-1'));
  });

  it('a socket joins the room for its own tenant, never for the tenant it names', () => {
    const { socket, handlers, joined } = fakeSocket('tenant-a');
    registerContactSocketHandlers(socket as never);
    handlers.get('contact:subscribe')!('contact-owned-by-tenant-b');

    // The room the socket landed in is tenant-a's, whatever id the client sent.
    expect(joined).toEqual([contactRoom('tenant-a', 'contact-owned-by-tenant-b')]);
    // And it is not the room a tenant-b event for that record is emitted to.
    expect(joined).not.toContain(contactRoom('tenant-b', 'contact-owned-by-tenant-b'));
  });

  it('the same holds for accounts', () => {
    const { socket, handlers, joined } = fakeSocket('tenant-a');
    registerAccountSocketHandlers(socket as never);
    handlers.get('account:subscribe')!('account-owned-by-tenant-b');

    expect(joined).toEqual([accountRoom('tenant-a', 'account-owned-by-tenant-b')]);
    expect(joined).not.toContain(accountRoom('tenant-b', 'account-owned-by-tenant-b'));
  });

  it('an event for tenant b reaches no room a tenant-a socket is in', () => {
    const a = fakeSocket('tenant-a');
    registerContactSocketHandlers(a.socket as never);
    registerAccountSocketHandlers(a.socket as never);
    a.handlers.get('contact:subscribe')!('contact-1');
    a.handlers.get('account:subscribe')!('account-1');

    const emittedTo = [contactRoom('tenant-b', 'contact-1'), accountRoom('tenant-b', 'account-1')];
    expect(emittedTo.filter((room) => a.joined.includes(room))).toEqual([]);
  });
});
