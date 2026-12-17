import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '../node_modules/.prisma/crm-client/index.js';

const url = process.env.QA_CRM_DATABASE_URL;
test('repair is opt-in, workspace scoped and idempotent', { skip: !url }, async () => {
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1');
  assert.match(target.pathname, /^\/qa_[a-z0-9_]+$/);
  const db = new PrismaClient({ datasources: { db: { url } } });
  const tenantId = randomUUID();
  const second = randomUUID();
  const where = { tenantId: { in: [tenantId, second] } };
  const run = (...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL('./reconcile-deal-outcomes.mjs', import.meta.url)), ...args,
  ], { env: { ...process.env, CRM_DATABASE_URL: url }, stdio: 'pipe', encoding: 'utf8' });

  async function seed(tenantId) {
    const ownerId = randomUUID();
    const account = await db.account.create({ data: { tenantId, ownerId, name: 'QA', tags: [] } });
    const pipeline = await db.pipeline.create({ data: { tenantId, name: 'Sales', currency: 'EGP' } });
    const stage = await db.stage.create({ data: { tenantId, pipelineId: pipeline.id, name: 'Won', isWon: true, order: 1 } });
    return { tenantId, ownerId, accountId: account.id, pipelineId: pipeline.id, stageId: stage.id, tags: [], competitors: [] };
  }

  try {
    const first = await seed(tenantId);
    const other = await seed(second);
    await db.deal.createMany({ data: [
      { ...first, name: 'Drifted' }, { ...other, name: 'Other tenant' },
      { ...first, name: 'Archived', deletedAt: new Date() },
      { ...first, name: 'Explicit loss', status: 'LOST' },
    ] });
    assert.throws(() => run('--apply'), /Specify one workspace/);
    assert.match(run('--tenant', tenantId), /WOULD REPAIR: 1 deals/);
    assert.equal(await db.deal.count({ where: { ...where, status: 'WON' } }), 0);
    assert.match(run('--tenant', tenantId, '--apply'), /REPAIRED: 1 deals/);
    assert.match(run('--tenant', tenantId, '--apply'), /No repairable rows/);
    const rows = await db.deal.findMany({ where: { ...where, status: 'WON' } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].tenantId, tenantId);
    assert.equal(rows[0].name, 'Drifted');
    assert.ok(rows[0].actualCloseDate);
  } finally {
    try {
      await db.$transaction([db.deal.deleteMany({ where }), db.stage.deleteMany({ where }),
        db.pipeline.deleteMany({ where }), db.account.deleteMany({ where })]);
    } finally { await db.$disconnect(); }
  }
});
