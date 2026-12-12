import type { Socket } from 'socket.io';
import type { AuthedSocket } from '../auth.middleware.js';
import { contactRoom } from '../rooms.js';

export function registerContactSocketHandlers(socket: Socket): void {
  // The tenant is the socket's verified JWT, never the client's payload, so the room a
  // socket joins is always inside its own tenant.
  const tenantId = (socket as AuthedSocket).data.user.tenantId;

  socket.on('contact:subscribe', (contactId: string) => {
    if (!contactId || typeof contactId !== 'string') {
      socket.emit('contact:subscribe_error', { code: 'INVALID_INPUT', message: 'contactId is required' });
      return;
    }
    socket.join(contactRoom(tenantId, contactId));
    socket.emit('contact:subscribed', { contactId });
  });

  socket.on('contact:unsubscribe', (contactId: string) => {
    if (!contactId || typeof contactId !== 'string') return;
    socket.leave(contactRoom(tenantId, contactId));
  });
}
