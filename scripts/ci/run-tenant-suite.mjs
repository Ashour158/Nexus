// Run from the workspace root. Owner credentials are for fixture setup only.
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';

const [service, output] = process.argv.slice(2);
const owner = process.env.NEXUS_TEST_ISOLATION_DATABASE_URL;
const app = process.env.NEXUS_TEST_ISOLATION_APP_DATABASE_URL;
if (!owner || !app || !service || !output || new URL(app).username !== 'nexus_app') {
  throw new Error('Expected service, results path, fixture URL and nexus_app URL');
}
const cwd = resolve('services', service);
const base = service.replace(/-service$/, '').replaceAll('-', '_').toUpperCase();
const env = {
  ...process.env,
  [`NEXUS_TEST_${base}_DATABASE_URL`]: owner,
  [`NEXUS_TEST_${base}_OWNER_DATABASE_URL`]: owner,
  [`NEXUS_TEST_${base}_APP_DATABASE_URL`]: app,
  [`${base}_TEST_ISOLATION_DATABASE_URL`]: owner,
  [`${base}_TEST_ISOLATION_APP_DATABASE_URL`]: app,
};
if (base === 'ACTIVITIES') env.ACTIVITIES_TEST_POOL_DATABASE_URL = app + '?connection_limit=5&pool_timeout=10';
if (base === 'FINANCE') env.FINANCE_TEST_DATABASE_URL = owner;
if (base === 'CRM') {
  env.OUTBOX_TEST_DATABASE_URL = owner;
  env.CRM_DATABASE_URL = app;
}
if (base === 'METADATA') env.METADATA_DATABASE_URL = app;
if (base === 'REPORTING') {
  env.CRM_REPORTING_TEST_URL = owner;
  env.CRM_REPORTING_BENCH_URL = owner;
}

// The HTTP suites return early on authenticated cases without a token. Sign
// a test principal using the same test secret as the local server.
function token() {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    sub: 'suite-user', tenantId: 'suite-tenant', email: 'suite@example.test',
    roles: ['USER'],
    // A short-lived full-access fixture exercises success paths. Separate tests
    // assert the rejection of unauthenticated and restricted requests.
    permissions: base === 'FINANCE' ? ['invoices:read', 'invoices:update'] : ['*'],
    exp: Math.floor(Date.now() / 1000) + 1200,
  };
  const data = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(claims);
  return data + '.' + createHmac('sha256', env.JWT_SECRET).update(data).digest('base64url');
}

const http = ['DATA', 'NOTIFICATION', 'PORTAL', 'CHATBOT', 'INCENTIVE', 'KNOWLEDGE', 'CADENCE', 'COMM', 'TERRITORY', 'PLANNING', 'FINANCE'];
let server;
try {
  if (http.includes(base)) {
    const port = process.env.SUITE_HTTP_PORT ?? '3210';
    const url = 'http://127.0.0.1:' + port;
    server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd, stdio: 'inherit',
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        NODE_ENV: 'test', PORT: port, JWT_SECRET: env.JWT_SECRET, LOG_LEVEL: 'warn',
        AUDIT_TRAIL: 'off', DATABASE_URL: app, [`${base}_DATABASE_URL`]: app,
        ENCRYPTION_MASTER_KEY: randomBytes(32).toString('hex'),
      },
    });
    const deadline = Date.now() + 150_000;
    for (;;) {
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(service + ' failed to start');
      const res = await fetch(url + '/health', { signal: AbortSignal.timeout(2000) }).catch(() => null);
      if (res?.ok && (await res.json()).service === service) break;
      await delay(500);
    }
    env[`${base}_SERVICE_TEST_URL`] = url;
    env.TEST_JWT_TOKEN = token();
    if (base === 'FINANCE') {
      env.FINANCE_TEST_TOKEN = env.TEST_JWT_TOKEN;
      env.FINANCE_SUITE_FIXTURES = '1';
    }
  }
  // Sharing/lookup fixtures and reporting DDL reuse names inside their own database.
  const args = [resolve('node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.config.ts',
    '--pool=forks', '--maxWorkers=2', '--hookTimeout=30000',
    '--reporter=json', '--outputFile=' + resolve(output)];
  // The portal public-surface suite truncates PortalUser and PortalShare
  // between cases. A parallel grants suite would lose live invite fixtures.
  if (['AUTH', 'CRM', 'REPORTING', 'FINANCE', 'STORAGE', 'PORTAL'].includes(base)) args.push('--no-file-parallelism');
  // The cross-service guided import is mandatory in the CRM leg below.
  if (base === 'DATA') args.push('--exclude', 'tests/csv-crm.integration.test.ts', '--exclude', 'tests/crm-starters.integration.test.ts');
  if (base === 'REPORTING') args.push('--testTimeout=600000');
  const tests = spawn(process.execPath, args, { cwd, stdio: 'inherit', env });
  const [status] = await once(tests, 'exit');
  process.exitCode = status ?? 1;
} finally {
  server?.kill();
}
