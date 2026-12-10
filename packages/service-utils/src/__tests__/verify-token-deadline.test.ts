/**
 * The JWKS fetch needs a deadline.
 *
 * A JWKS endpoint that accepts the connection and never answers is what an
 * overloaded auth-service or a half-open socket looks like from inside the
 * process, and without a deadline it holds token verification - so every
 * authenticated request - for undici's 300 s default. The positive case proves the
 * deadline does not break a real keyset; the negative case proves it rejects
 * instead of waiting.
 *
 * scripts/verify-fetch-deadlines-control.sh removes the signal and requires the
 * negative case to go red.
 */
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { JWKS_FETCH_TIMEOUT_MS, resolveJwksPublicKey } from '../verify-token.js';

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;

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

function tokenFor(kid: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'u1', exp: 9999999999 })).toString('base64url');
  return `${header}.${payload}.signature-not-checked-here`;
}

describe('the JWKS fetch is bounded', () => {
  it('resolves a real keyset through the deadline', async () => {
    const server = track(
      createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [{ ...jwk, kid: 'key-1', alg: 'RS256', use: 'sig' }] }));
      })
    );
    servers.push(server);
    const port = await listen(server);

    const pem = await resolveJwksPublicKey(`http://127.0.0.1:${port}/jwks.json`, tokenFor('key-1'));

    expect(pem).toContain('BEGIN PUBLIC KEY');
    expect(createPublicKey(pem).export({ format: 'jwk' })).toMatchObject({ kty: 'RSA' });
  });

  it('rejects instead of waiting when the keyset never answers', async () => {
    // Accepts the connection, reads the request, never replies.
    const server = track(createServer(() => {}));
    servers.push(server);
    const port = await listen(server);

    const startedAt = Date.now();
    await expect(
      resolveJwksPublicKey(`http://127.0.0.1:${port}/jwks.json`, tokenFor('key-1'), 250)
    ).rejects.toThrow();
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2000);
    expect(JWKS_FETCH_TIMEOUT_MS).toBe(5000);
  }, 10_000);
});
