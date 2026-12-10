/**
 * End-to-end: a user with MFA enabled signs in.
 *
 * This drives the whole path the way a person walks it: password accepted, the
 * server answers with an mfaToken instead of a session, the authenticator code
 * is submitted, and a real session comes back. Nothing here calls verifyMfaCode
 * directly; a unit test of the TOTP comparison would have passed while the login
 * path was broken, which is exactly what happened.
 *
 * Two cases on purpose:
 *   1. enrolment then login - the path a new user takes.
 *   2. login only, with the configuration enabled directly in the store - so a
 *      break in enrolment does not hide a break in login, and the reverse.
 *
 * WHAT THIS CANNOT PROVE, and it matters: there is no Postgres and no row-level
 * security in this harness. In production the MFA verify handler reads the user
 * on the tenant-scoped client with no tenant bound, which under RLS returns
 * null and surfaces to the user as "Invalid TOTP code". This harness would not
 * catch that, because the fake store has no policy to enforce. The RLS-enforced
 * version of this test belongs in the database-backed job; the assertion shape
 * below is written so it can be lifted there unchanged.
 */
import { createHmac } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

vi.mock('../../services/auth-service/src/lib/login-throttle.js', () => ({
  getLoginLock: async () => ({ locked: false, retryAfterSec: 0 }),
  recordLoginFailure: async () => undefined,
  clearLoginFailures: async () => undefined,
}));

vi.mock('@nexus/service-utils', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createRedisClient: () => ({
      get: async () => null,
      set: async () => 'OK',
      del: async () => 1,
      ttl: async () => -1,
      incr: async () => 1,
      expire: async () => 1,
      ping: async () => 'PONG',
      quit: async () => 'OK',
      on: () => undefined,
    }),
  };
});

import { JwksKeyStore } from '../../services/auth-service/src/lib/jwt.js';
import { registerAuthRoutes } from '../../services/auth-service/src/routes/auth.js';
import { registerMfaRoutes } from '../../services/auth-service/src/routes/mfa.routes.js';
import { createRecordingProducer, createStore } from './helpers/store.js';

let keyStore: JwksKeyStore;

beforeAll(async () => {
  keyStore = new JwksKeyStore();
  await keyStore.generateKeyPair();
});

/**
 * RFC 6238 TOTP, computed here rather than imported: the harness should not
 * depend on the same library the code under test uses, or a wrong period or
 * digit count in that library would agree with itself and the test would pass.
 */
function totp(secretBase32: string, atMs = Date.now(), period = 30, digits = 6): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secretBase32.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index === -1) throw new Error(`bad base32 char ${char}`);
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 1000 / period)));
  const hmac = createHmac('sha1', bytes).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

const SIGNUP = {
  companyName: 'Acme Robotics',
  email: 'mfa@acme.test',
  password: 'Correct-Horse-Battery-9',
  firstName: 'Ada',
  lastName: 'Lovelace',
};

interface Harness {
  app: FastifyInstance;
  store: ReturnType<typeof createStore>;
  close: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const store = createStore();
  const { producer } = createRecordingProducer();
  const app = Fastify({ logger: false });

  app.addHook('preHandler', async (request) => {
    (request as unknown as { requestContext: Map<string, string> }).requestContext = new Map();
    const header = request.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const { payload } = await keyStore.verify(header.slice(7).trim());
      (request as unknown as { user: unknown }).user = payload;
    }
  });

  const audit = { log: async () => undefined, record: async () => undefined, write: async () => undefined };

  await registerAuthRoutes(app as never, store.prisma, keyStore, producer as never, audit as never);
  await registerMfaRoutes(app as never, store.prisma, keyStore);
  await app.ready();

  return { app, store, close: async () => { await app.close(); } };
}

async function register(h: Harness) {
  const res = await h.app.inject({ method: 'POST', url: '/api/v1/auth/register', payload: SIGNUP });
  expect(res.statusCode, res.payload.slice(0, 300)).toBe(201);
  return JSON.parse(res.payload).data.accessToken as string;
}

/** Enrol, returning the base32 secret. `enable` drives the public enable call. */
async function enrol(h: Harness, accessToken: string, enable = true) {
  const setup = await h.app.inject({
    method: 'POST',
    url: '/api/v1/auth/mfa/setup',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  expect(setup.statusCode, setup.payload.slice(0, 300)).toBe(200);
  const { secret } = JSON.parse(setup.payload).data as { secret: string };

  if (!enable) return secret;

  const enableRes = await h.app.inject({
    method: 'POST',
    url: '/api/v1/auth/mfa/enable',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: { code: totp(secret) },
  });
  expect(enableRes.statusCode, `enable replied ${enableRes.statusCode}: ${enableRes.payload.slice(0, 300)}`).toBe(200);
  return secret;
}

describe('e2e: a user with MFA signs in', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  // KNOWN BROKEN, and it fails on purpose so the moment it is fixed this test
  // goes red and the marker has to be removed. Two independent defects today:
  //   1. POST /auth/mfa/enable answers 500 "Invalid TOTP code" for a correct
  //      code: verifyAndEnableMfa calls verifyMfaCode, which returns false
  //      whenever config.enabledAt is null - which it always is before the
  //      enable call sets it. MFA cannot be turned on at all.
  //   2. POST /auth/mfa/verify answers 401 "Invalid MFA token type" for a valid
  //      challenge token: the route casts the JwksKeyStore.verify RESULT as the
  //      payload, so payload.type and payload.sub are both undefined.
  it.fails('enrols in MFA, is challenged at login, submits a code and gets a session', async () => {
    const accessToken = await register(h);
    const secret = await enrol(h, accessToken);

    // Password alone must not be enough any more.
    const login = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: SIGNUP.email, password: SIGNUP.password },
    });
    expect(login.statusCode, login.payload.slice(0, 300)).toBe(200);
    const challenge = JSON.parse(login.payload).data as { mfaRequired?: boolean; mfaToken?: string };
    expect(challenge.mfaRequired).toBe(true);
    expect(challenge.mfaToken).toBeTruthy();

    // A wrong code is refused, and refused as a wrong code.
    const wrong = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      payload: { mfaToken: challenge.mfaToken, code: '000000' },
    });
    expect(wrong.statusCode).toBe(401);

    const verify = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      payload: { mfaToken: challenge.mfaToken, code: totp(secret) },
    });
    expect(verify.statusCode, `verify replied ${verify.statusCode}: ${verify.payload.slice(0, 300)}`).toBe(200);
    const session = JSON.parse(verify.payload).data as { accessToken?: string; refreshToken?: string };
    expect(session.accessToken).toBeTruthy();

    // The token is a real session, not just a string: it verifies against the
    // same key store and it opens a protected route.
    const { payload } = await keyStore.verify(session.accessToken!);
    expect(payload.email).toBe(SIGNUP.email);
    const me = await h.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(me.statusCode, me.payload.slice(0, 300)).toBe(200);
  });

  // Same marker: defect 2 above makes the verify endpoint refuse every token, so
  // this cannot pass until the route reads the payload out of the verify result.
  it.fails('challenges and verifies for a user enabled outside the enrolment flow', async () => {
    // Separates the login path from enrolment: if enrolment is broken, this case
    // still tells us whether a correct code produces a session.
    const accessToken = await register(h);
    // Deliberately not the enable call: this case is about the login path, and
    // enrolment has its own case above.
    const secret = await enrol(h, accessToken, false);

    const row = h.store.tables.mfaConfiguration[0];
    expect(row, 'enrolment stored no mfa configuration').toBeTruthy();
    row.enabledAt = new Date();

    const login = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: SIGNUP.email, password: SIGNUP.password },
    });
    const challenge = JSON.parse(login.payload).data as { mfaRequired?: boolean; mfaToken?: string };
    expect(challenge.mfaRequired).toBe(true);

    const verify = await h.app.inject({
      method: 'POST',
      url: '/api/v1/auth/mfa/verify',
      payload: { mfaToken: challenge.mfaToken, code: totp(secret) },
    });
    expect(verify.statusCode, `verify replied ${verify.statusCode}: ${verify.payload.slice(0, 300)}`).toBe(200);
  });
});
