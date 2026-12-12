export function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function dealRoom(tenantId: string, dealId: string): string {
  return `tenant:${tenantId}:deal:${dealId}`;
}

/**
 * Tenant-scoped record rooms. The tenant is the first argument and comes from the
 * server's own view of the connection (the verified JWT on the join side, the event
 * envelope on the emit side), so a client-supplied record id alone can never name a
 * room that another tenant's sockets are in. Before this, `contact:<id>` and
 * `account:<id>` were global: any authenticated socket could join the room for another
 * tenant's record and receive its events, because neither handler authorised the id.
 */
export function contactRoom(tenantId: string, contactId: string): string {
  return `tenant:${tenantId}:contact:${contactId}`;
}

export function accountRoom(tenantId: string, accountId: string): string {
  return `tenant:${tenantId}:account:${accountId}`;
}

/**
 * Tenant-scoped module list room. A client that `subscribe`s to a whole module
 * (e.g. a deals list page) joins this room and receives every event for that
 * module within its own tenant — and no other tenant's, because the tenantId is
 * taken from the socket's verified JWT, never from client input.
 */
export function moduleRoom(tenantId: string, module: string): string {
  return `tenant:${tenantId}:module:${module}`;
}

/**
 * Tenant-scoped module record room. A client that `subscribe`s to a specific
 * record (e.g. `deal:<id>`) joins this room. Kept distinct from the legacy
 * global record rooms (`deal:<id>`) so the generic subscription path can never
 * leak across tenants.
 */
export function moduleRecordRoom(tenantId: string, module: string, recordId: string): string {
  return `tenant:${tenantId}:module:${module}:${recordId}`;
}
