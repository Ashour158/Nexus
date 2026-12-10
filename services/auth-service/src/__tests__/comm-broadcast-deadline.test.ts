/**
 * The comm-service broadcast on the password-reset path needs a deadline.
 *
 * It sits in front of the local-outbox fallback: if comm-service accepts the
 * connection and never answers, the request holds for undici's 300 s default and
 * the fallback that would have delivered the email never runs. The positive case
 * proves the deadline does not break a real response; the negative case proves it
 * rejects instead of waiting.
 *
 * scripts/verify-fetch-deadlines-control.sh removes the signal and requires the
 * negative case to go red.
 */
import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { EMAIL_BROADCAST_TIMEOUT_MS, postEmailBroadcast } from '../lib/comm-broadcast.js';

const sockets = new Set<Socket>();
function track(server: Server): Server {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return server;
}
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address === 'string' || address === null) throw new Error('no port');
  return address.port;
}
const servers: Server[] = [];
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the comm-service broadcast is bounded', () => {
  it('returns the response through the deadline', async () => {
    const server = track(
      createServer((_req, res) => {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ queued: true }));
      })
    );
    servers.push(server);
    const port = await listen(server);

    const response = await postEmailBroadcast({
      commUrl: `http://127.0.0.1:${port}`,
      internalToken: 'test-token',
      body: { tenantId: 't1', recipients: ['a@example.com'], subject: 's', htmlBody: 'b' },
    });

    expect(response.ok).toBe(true);
  });

  it('rejects instead of waiting when comm-service never answers', async () => {
    const server = track(createServer(() => {}));
    servers.push(server);
    const port = await listen(server);

    const startedAt = Date.now();
    await expect(
      postEmailBroadcast({
        commUrl: `http://127.0.0.1:${port}`,
        internalToken: 'test-token',
        body: { tenantId: 't1', recipients: ['a@example.com'], subject: 's', htmlBody: 'b' },
        timeoutMs: 250,
      })
    ).rejects.toThrow();
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2000);
    expect(EMAIL_BROADCAST_TIMEOUT_MS).toBe(5000);
  }, 10_000);
});
