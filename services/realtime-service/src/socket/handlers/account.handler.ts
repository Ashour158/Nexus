import type { Socket } from 'socket.io';
import type { AuthedSocket } from '../auth.middleware.js';
import { accountRoom } from '../rooms.js';

export function registerAccountSocketHandlers(socket: Socket): void {
  // The tenant is the socket's verified JWT, never the client's payload.
  const tenantId = (socket as AuthedSocket).data.user.tenantId;

  socket.on('account:subscribe', (accountId: string) => {
    if (!accountId || typeof accountId !== 'string') {
      socket.emit('account:subscribe_error', { code: 'INVALID_INPUT', message: 'accountId is required' });
      return;
    }
    socket.join(accountRoom(tenantId, accountId));
    socket.emit('account:subscribed', { accountId });
  });

  socket.on('account:unsubscribe', (accountId: string) => {
    if (!accountId || typeof accountId !== 'string') return;
    socket.leave(accountRoom(tenantId, accountId));
  });
}
