import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = resolve(root, 'scripts/check-tenant-binding.mjs');

/**
 * Widening a check is only safe if the check still bites, so these fixtures are
 * the proof for both consumer assertions:
 *
 *   A4  a consumer that binds nothing fails; one that binds, directly or through
 *       a service-local binder, passes.
 *   A8  a consumer that reads `payload.tenantId` and binds nothing fails; one
 *       that reads it and binds passes. A8 exists because A4 cannot see this: a
 *       consumer that reads the payload and calls an envelope-only binder looks
 *       identical to one that binds the tenant it actually uses.
 *
 * Every passing case asserts the gate saw the fixture service, so a pass cannot
 * be the silence of a service that was never inspected.
 */
async function gate(files) {
  const dir = await mkdtemp(resolve(tmpdir(), 'nexus-tenant-fixture-'));
  try {
    const all = {
      'scripts/tenant-binding-allowlist.json': JSON.stringify({ services: {}, markers: { baseline: 0 } }),
      'services/x-service/package.json': '{"name":"x-service"}\n',
      'services/x-service/prisma/schema.prisma':
        'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\n',
      'services/x-service/src/prisma.ts': [
        "import { createTenantScopedClient } from '@nexus/service-utils';",
        'export const prisma = createTenantScopedClient({} as any);',
        '',
      ].join('\n'),
      ...files,
    };
    for (const [name, contents] of Object.entries(all)) {
      const target = resolve(dir, name);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
    }
    const result = spawnSync(process.execPath, [script, '--check'], { cwd: dir, encoding: 'utf8' });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const CONSUMER = 'services/x-service/src/consumers/deal.consumer.ts';
const BINDER = 'services/x-service/src/consumers/tenant-bound.ts';

const consumerFile = (imports, register) =>
  [
    "import { NexusConsumer } from '@nexus/kafka';",
    ...imports,
    'export async function start() {',
    "  const consumer = new NexusConsumer('x-group');",
    register,
    "  await consumer.subscribe(['deal.created']);",
    '  return consumer;',
    '}',
    '',
  ].join('\n');

const ENVELOPE_HANDLER = [
  "  consumer.on('deal.created', async (event) => {",
  '    await prisma.deal.findMany({ where: { tenantId: event.tenantId } });',
  '  });',
].join('\n');

const PAYLOAD_HANDLER = [
  "  consumer.on('deal.created', async (event) => {",
  '    const payload = (event.payload ?? {}) as { tenantId?: string };',
  '    const tenantId = payload.tenantId;',
  '    if (!tenantId) return;',
  '    await prisma.deal.findMany({ where: { tenantId } });',
  '  });',
].join('\n');

const BINDER_FILE = [
  "import { runInTenantScope } from '@nexus/service-utils';",
  'export function onTenantEvent(consumer: any, eventType: string, handler: any) {',
  '  return consumer.on(eventType, (event: any, raw: unknown) => {',
  '    const tenantId = event?.tenantId;',
  "    if (typeof tenantId !== 'string') throw new Error('no tenant on the envelope');",
  '    return runInTenantScope({ tenantId }, () => handler(event, raw));',
  '  });',
  '}',
  '',
].join('\n');

test('A4 fails a consumer that calls neither binder', async () => {
  const { status, out } = await gate({
    [CONSUMER]: consumerFile([], ENVELOPE_HANDLER),
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.match(out, /A4 Kafka consumer does not bind a tenant \(services\/x-service\/src\/consumers\/deal\.consumer\.ts\)/);
  assert.equal(status, 1);
});

test('A4 passes a consumer that calls runWithTenant directly', async () => {
  const { out } = await gate({
    [CONSUMER]: consumerFile(
      ["import { runWithTenant } from '@nexus/service-utils/request-context';"],
      [
        "  consumer.on('deal.created', async (event) => {",
        '    await runWithTenant(String(event.tenantId), () =>',
        '      prisma.deal.findMany({ where: { tenantId: event.tenantId } })',
        '    );',
        '  });',
      ].join('\n')
    ),
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.doesNotMatch(out, /A4/);
});

test('A4 passes a consumer that calls a service-local binder', async () => {
  const { out } = await gate({
    [BINDER]: BINDER_FILE,
    [CONSUMER]: consumerFile(["import { onTenantEvent } from './tenant-bound.js';"], [
      "  onTenantEvent(consumer, 'deal.created', async (event: any) => {",
      '    await prisma.deal.findMany({ where: { tenantId: event.tenantId } });',
      '  });',
    ].join('\n')),
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.doesNotMatch(out, /A4/);
});

test('A8 fails a consumer that reads payload.tenantId and binds nothing', async () => {
  const { status, out } = await gate({
    [CONSUMER]: consumerFile([], PAYLOAD_HANDLER),
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.match(
    out,
    /A8 Kafka consumer reads the tenant from the payload but binds nothing \(services\/x-service\/src\/consumers\/deal\.consumer\.ts\)/
  );
  assert.equal(status, 1);
});

test('A8 passes a consumer that reads payload.tenantId and binds through a binder', async () => {
  const { out } = await gate({
    [BINDER]: BINDER_FILE,
    [CONSUMER]: consumerFile(["import { onTenantEvent } from './tenant-bound.js';"], [
      "  onTenantEvent(consumer, 'deal.created', async (event: any) => {",
      '    const payload = (event.payload ?? {}) as { tenantId?: string };',
      '    const tenantId = payload.tenantId;',
      '    if (!tenantId) return;',
      '    await prisma.deal.findMany({ where: { tenantId } });',
      '  });',
    ].join('\n')),
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.doesNotMatch(out, /A8/);
});

test('A8 leaves a consumer that reads only the envelope alone', async () => {
  const { out } = await gate({
    [CONSUMER]: consumerFile(["import { onTenantEvent } from './tenant-bound.js';"], [
      "  onTenantEvent(consumer, 'deal.created', async (event: any) => {",
      '    await prisma.deal.findMany({ where: { tenantId: event.tenantId } });',
      '  });',
    ].join('\n')),
    [BINDER]: BINDER_FILE,
  });
  assert.match(out, /1 service\(s\)/, 'fixture service must be seen by the gate');
  assert.doesNotMatch(out, /A8/);
});
