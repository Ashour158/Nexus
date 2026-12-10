/**
 * A minimal in-process Redis, for the core-loop walk.
 *
 * crm-service caches list reads and invalidates them after writes
 * (services/crm-service/src/lib/read-cache.ts, @nexus/cache). The cache is
 * best-effort by design, but "best-effort" is not "free": with no Redis
 * listening, ioredis queues each command until a connection exists, and crm's
 * post-write data-quality refreshes run inside a tenant-scoped transaction. Three
 * of those hanging is enough to take all three connections in crm-service's pool
 * and turn the next read into a 500. That is a real fragility worth knowing
 * about, but it is not the chain under test here, and a walk that fails on it
 * proves nothing about quote-to-cash.
 *
 * So this file speaks enough of the RESP protocol for ioredis to connect and for
 * the cache layer to work: PING, INFO, GET, SET, SETEX, DEL, KEYS, FLUSHALL,
 * FLUSHDB, EXISTS, EXPIRE, TTL, MGET, SCAN, CONFIG GET, CLIENT SETNAME,
 * SUBSCRIBE-free. It is a test double for infrastructure the product treats as
 * optional, not a substitute for any part of the chain.
 */

import { createServer, type Server, type Socket } from 'node:net';

interface Entry {
  value: string;
  expiresAt: number | null;
}

export interface RedisStub {
  url: string;
  port: number;
  close: () => Promise<void>;
  /** Commands served, by name. Lets a test show the cache was actually used. */
  commandCounts: () => Record<string, number>;
}

function encode(value: unknown): string {
  if (value === null || value === undefined) return '$-1\r\n';
  if (typeof value === 'number') return `:${value}\r\n`;
  if (Array.isArray(value)) {
    return `*${value.length}\r\n${value.map(encode).join('')}`;
  }
  if (value instanceof Error) return `-${value.message}\r\n`;
  const text = String(value);
  return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
}

/** Parses one RESP array of bulk strings (what ioredis sends). */
function parseCommand(buffer: Buffer): { args: string[]; rest: Buffer } | null {
  if (buffer.length === 0) return null;
  if (buffer[0] !== 0x2a) return null; // '*'
  const headerEnd = buffer.indexOf('\r\n');
  if (headerEnd === -1) return null;
  const count = Number(buffer.subarray(1, headerEnd).toString());
  let offset = headerEnd + 2;
  const args: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) return null;
    if (buffer[offset] !== 0x24) return null; // '$'
    const length = Number(buffer.subarray(offset + 1, lineEnd).toString());
    const start = lineEnd + 2;
    const end = start + length;
    if (buffer.length < end + 2) return null;
    args.push(buffer.subarray(start, end).toString());
    offset = end + 2;
  }
  return { args, rest: buffer.subarray(offset) };
}

export async function startRedisStub(port = 0): Promise<RedisStub> {
  const store = new Map<string, Entry>();
  const counts: Record<string, number> = {};
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const parsed = parseCommand(pending);
        if (!parsed) break;
        pending = parsed.rest;
        const [name, ...args] = parsed.args;
        const command = (name ?? '').toUpperCase();
        counts[command] = (counts[command] ?? 0) + 1;
        const live = (key: string): string | null => {
          const entry = store.get(key);
          if (!entry) return null;
          if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
            store.delete(key);
            return null;
          }
          return entry.value;
        };
        let reply: unknown;
        switch (command) {
          case 'PING':
            reply = 'PONG';
            break;
          case 'INFO':
            reply =
              '# Server\r\nredis_version:7.0.0\r\nredis_mode:standalone\r\n# Clients\r\nconnected_clients:1\r\n';
            break;
          case 'CLIENT':
            reply = 'OK';
            break;
          case 'CONFIG':
            reply = ['maxmemory', '0'];
            break;
          case 'SELECT':
          case 'SETNAME':
            reply = 'OK';
            break;
          case 'GET':
            reply = live(args[0] ?? '');
            break;
          case 'MGET':
            reply = args.map((key) => live(key));
            break;
          case 'SET': {
            const key = args[0] ?? '';
            const value = args[1] ?? '';
            const pxIndex = args.findIndex((a) => a.toUpperCase() === 'PX');
            const exIndex = args.findIndex((a) => a.toUpperCase() === 'EX');
            const ttlMs =
              pxIndex >= 0 ? Number(args[pxIndex + 1]) : exIndex >= 0 ? Number(args[exIndex + 1]) * 1000 : null;
            store.set(key, { value, expiresAt: ttlMs === null ? null : Date.now() + ttlMs });
            reply = 'OK';
            break;
          }
          case 'SETEX': {
            const key = args[0] ?? '';
            const seconds = Number(args[1] ?? '0');
            store.set(key, { value: args[2] ?? '', expiresAt: Date.now() + seconds * 1000 });
            reply = 'OK';
            break;
          }
          case 'PSETEX': {
            const key = args[0] ?? '';
            const ms = Number(args[1] ?? '0');
            store.set(key, { value: args[2] ?? '', expiresAt: Date.now() + ms });
            reply = 'OK';
            break;
          }
          case 'DEL':
          case 'UNLINK': {
            let removed = 0;
            for (const key of args) if (store.delete(key)) removed += 1;
            reply = removed;
            break;
          }
          case 'EXISTS': {
            let found = 0;
            for (const key of args) if (live(key) !== null) found += 1;
            reply = found;
            break;
          }
          case 'EXPIRE': {
            const entry = store.get(args[0] ?? '');
            if (!entry) {
              reply = 0;
              break;
            }
            entry.expiresAt = Date.now() + Number(args[1] ?? '0') * 1000;
            reply = 1;
            break;
          }
          case 'TTL': {
            const entry = store.get(args[0] ?? '');
            reply = !entry ? -2 : entry.expiresAt === null ? -1 : Math.ceil((entry.expiresAt - Date.now()) / 1000);
            break;
          }
          case 'KEYS': {
            const pattern = args[0] ?? '*';
            const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
            reply = [...store.keys()].filter((key) => live(key) !== null && regex.test(key));
            break;
          }
          case 'SCAN': {
            const pattern = args[args.findIndex((a) => a.toUpperCase() === 'MATCH') + 1] ?? '*';
            const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
            const keys = [...store.keys()].filter((key) => live(key) !== null && regex.test(key));
            // RESP2 cursor reply: [cursor, [keys...]]
            socket.write(`*2\r\n${encode('0')}${encode(keys)}`);
            continue;
          }
          case 'FLUSHALL':
          case 'FLUSHDB':
            store.clear();
            reply = 'OK';
            break;
          case 'QUIT':
            socket.write(encode('OK'));
            socket.end();
            continue;
          default:
            reply = new Error(`ERR unknown command '${command}'`);
        }
        socket.write(encode(reply));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;

  return {
    url: `redis://127.0.0.1:${boundPort}`,
    port: boundPort,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    commandCounts: () => ({ ...counts }),
  };
}
