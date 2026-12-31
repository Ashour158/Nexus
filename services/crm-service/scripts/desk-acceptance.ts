// Isolated PostgreSQL and the native route handlers. No production credentials.
import { getSharedCache } from '@nexus/cache';
import type { NexusProducer } from '@nexus/kafka';
import { randomUUID, createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { PrismaClient } from '../../../node_modules/.prisma/crm-client/index.js';
import { createCrmPrisma } from '../src/prisma.js';
import { createService, currentInternalServiceToken, globalErrorHandler, ROLE_PERMISSIONS, enterTenantScope } from '@nexus/service-utils';

async function exercise() {
  const url = new URL(process.env.CRM_DATABASE_URL!);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/desk_test');
  const cache = getSharedCache({ url: 'redis://127.0.0.1:6379', keyPrefix: 'qa-renewals-' + randomUUID() });
  const seed = new PrismaClient();
  const db = createCrmPrisma();
  process.env.AUDIT_TRAIL = 'off';
  const app = await createService({
    name: 'crm-service',
    port: 3001,
    corsOrigins: [],
    jwtSecret: randomUUID(),
    publicPrefixes: ['/api/v1/desk-bridge/command'],
  });
  app.setErrorHandler(globalErrorHandler);
  const tenantId = randomUUID(),
    accountId = randomUUID(),
    actorId = 'operator';
  const deskExpiresAt = new Date(Date.now() + 50000).toISOString();
  const pair = {
    crmTenantId: tenantId,
    deskTenantId: 'desk',
    pairId: 'pair',
    epoch: 1,
    secret: randomUUID(),
    deskOrigin: 'https://desk.example.test',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    links: [
      {
        confirmed: true,
        accountId,
        crmActors: [actorId],
        deskActors: ['agent'],
        scopes: [
          'service-case',
          'summary',
          'create',
          'referral',
          'account',
          'conversation',
          'reply',
          'referrals',
          'attachment',
        ],
      },
    ],
  };
  const path = '/api/v1/accounts/' + accountId + '/desk';
  const full = ['accounts:read', 'tickets:read', 'tickets:create', 'deals:update'];
  let role = 'SALES_REP',
    permissions = full,
    actor = actorId;
  const saved = globalThis.fetch;
  try {
    await seed.account.create({ data: { tenantId, id: accountId, name: 'Fixture', ownerId: actorId } });
    const reviewId = randomUUID();
    const reviewIntent = reviewId.slice(0, 14) + '8' + reviewId.slice(15);
    let currentReview = reviewIntent;
    const effects = new Set<string>();
    let lost = false;
    let beforeResponse: (() => Promise<void>) | undefined;
    globalThis.fetch = async (target, init) => {
      if (String(target).endsWith('/api/v1/internal/users/operator/reports?recursive=true')) {
        assert.equal(new Headers(init?.headers).get('x-tenant-id'), tenantId);
        return Response.json({ success: true, data: [] });
      }
      assert.equal(target, pair.deskOrigin + '/api/v1/crm-bridge/command');
      const call = JSON.parse(String(init?.body));
      assert.equal(
        new Headers(init?.headers).get('x-nexus-signature'),
        createHmac('sha256', pair.secret).update(String(init?.body)).digest('hex'),
      );
      const item = {
        id: 'case1',
        number: 'D-42',
        status: 'OPEN',
        priority: 'HIGH',
        createdAt: call.issuedAt,
        updatedAt: call.issuedAt,
        privateNote: 'never project',
      };
      if (call.operation === 'renewal-evidence' && beforeResponse) await beforeResponse();
      if (call.operation === 'renewal-evidence')
        return Response.json({
          accountId, caseId: call.payload.caseId, intentId: currentReview, reviewMessageId: 'm1',
          caseNumber: 'D-42', buyer: 'Buyer', requestedAt: call.issuedAt, excerpt: 'Please renew',
          internalNote: 'never project',
        });
      if (call.operation === 'service-case')
        return Response.json({
          accountId,
          caseId: 'case1',
          status: 'RESOLVED',
          resolvedAt: call.issuedAt,
          updatedAt: call.issuedAt,
          number: 'D-42',
          privateNote: 'never',
          deskTenantId: 'untrusted',
        });
      if (beforeResponse) await beforeResponse();
      if (call.operation === 'summary')
        return Response.json({ contactId: call.payload.contactId, accountId, cases: [item], total: 1, deskExpiresAt });
      const message = {
        id: 'm1',
        body: 'Hello',
        author: 'AGENT',
        createdAt: call.issuedAt,
        internalNote: 'hidden',
      };
      if (call.operation === 'receipt') return Response.json({ accountId, case: item, contactId: call.payload.contactId });
      if (call.operation === 'conversation')
        return Response.json({ accountId, caseId: 'case1', messages: [message], total: 1 });
      if (call.operation === 'attachment')
        return Response.json({
          accountId,
          caseId: 'case1',
          messageId: 'm1',
          attachmentId: 'a1',
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          contentBase64: 'JVBERg==',
        });
      if (call.operation === 'reply') return Response.json({ accountId, caseId: 'case1', message });
      effects.add(call.payload.intentId);
      if (lost) {
        lost = false;
        throw new Error('lost reply');
      }
      return Response.json({ accountId, case: item });
    };
    const { registerAccountsRoutes } = await import('../src/routes/accounts.routes.js');
    const { registerDealsRoutes } = await import('../src/routes/deals.routes.js');
    const { registerActivitiesRoutes } = await import('../src/routes/activities.routes.js');
    const { recordSharingGuard } = await import('../src/lib/record-sharing-guard.js');
    const { registerDeskBridge } = await import('../src/routes/desk-bridge.routes.js');
    app.addHook('preHandler', async (req) => {
      if (req.user) enterTenantScope({ tenantId: req.user.tenantId, userId: req.user.sub });
    });
    app.addHook('preHandler', recordSharingGuard(db));
    const auth = () => ({
      authorization:
        'Bearer ' +
        app.jwt.sign({ sub: actor, tenantId, email: 'fixture@example.test', roles: [role], permissions }),
    });
    await registerDeskBridge(app, db);
    const producer = { publish: async () => undefined } as unknown as NexusProducer;
    await registerAccountsRoutes(app, db, producer);
    await registerDealsRoutes(app, db, producer);
    await registerActivitiesRoutes(app, db, producer);
    delete process.env.NEXUS_DESK_BRIDGE;
    await app.ready();
    assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 401);
    const read = () => app.inject({ method: 'GET', headers: auth(), url: path });
    assert.equal((await read()).json().data.connected, false);
    process.env.NEXUS_DESK_BRIDGE = JSON.stringify([pair]);
    const payload = { intentId: randomUUID(), subject: 'Fault', description: 'Screen', priority: 'HIGH' };
    const post = () => app.inject({ method: 'POST', headers: auth(), url: path, payload });
    for (const [profile, rights] of Object.entries(ROLE_PERMISSIONS)) {
      role = profile;
      permissions = [...rights];
      const canView = ['SUPER_ADMIN', 'ADMIN', 'SALES_MANAGER', 'CUSTOMER_SUCCESS'].includes(role);
      const canCreate = ['SUPER_ADMIN', 'ADMIN', 'CUSTOMER_SUCCESS'].includes(role);
      const canReview = ['SUPER_ADMIN', 'ADMIN', 'SALES_MANAGER'].includes(role);
      const response = await read();
      assert.equal(response.statusCode, canView ? 200 : 403, profile + response.body);
      const referrals = await app.inject({ method: 'GET', headers: auth(), url: path + '/referrals' });
      assert.equal(referrals.statusCode, canReview ? 200 : 403, profile + referrals.body);
      const probe = await app.inject({
        method: 'POST',
        headers: auth(),
        url: path,
        payload: { ...payload, intentId: randomUUID() },
      });
      assert.equal(probe.statusCode, canCreate ? 200 : 403, profile + probe.body);
      const thread = await app.inject({
        method: 'GET',
        url: path + '/conversation?caseId=case1',
        headers: auth(),
      });
      assert.equal(thread.statusCode, canView ? 200 : 403, profile + thread.body);
      for (const result of [response, referrals, probe, thread])
        assert.equal(result.headers['cache-control'], 'private, no-store', profile + ' scope-dependent response');
      if (canView) assert.equal(thread.json().data.messages[0].internalNote, undefined);
      const reply = await app.inject({
        method: 'POST',
        url: path + '/reply',
        headers: auth(),
        payload: { caseId: 'case1', intentId: randomUUID(), body: 'Hello' },
      });
      assert.equal(reply.statusCode, canCreate ? 200 : 403, profile + reply.body);
      console.log(profile, response.statusCode, referrals.statusCode, probe.statusCode);
    }
    effects.clear();
    lost = true;
    permissions = ['accounts:read'];
    assert.equal((await read()).statusCode, 403);
    permissions = ['accounts:read', 'tickets:read'];
    assert.equal((await post()).statusCode, 403);
    const list = await read();
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().data.cases[0].privateNote, undefined);
    const verify = (caseId: string) =>
      app.inject({ method: 'GET', headers: auth(), url: path + '/service-case?caseId=' + caseId });
    assert.equal((await verify('case1')).statusCode, 403);
    permissions = [...full, 'quotes:read'];
    const verified = await verify('case1');
    assert.equal(verified.statusCode, 200, verified.body);
    assert.equal(verified.json().data.deskTenantId, 'desk');
    assert.equal(verified.json().data.epoch, 1);
    assert.equal(verified.json().data.privateNote, undefined);
    assert.equal((await verify('wrong')).statusCode, 503);
    process.env.DESK_BILLING_SECRET = randomUUID();
    Object.assign(process.env, { INTERNAL_SERVICE_TOKEN: randomUUID() });
    const bill = (caseId = 'case1', timestamp = String(Date.now()), requestedBy = actorId) => {
      const signature = createHmac('sha256', process.env.DESK_BILLING_SECRET!)
        .update(JSON.stringify([timestamp, tenantId, accountId, 'case1', '', actorId])).digest('hex');
      return app.inject({
        method: 'GET',
        url: '/internal/accounts/' + accountId + '/desk/billing-check?caseId=' + caseId + '&requesterId=' + requestedBy,
        headers: {
          'x-tenant-id': tenantId, 'x-service-token': currentInternalServiceToken(),
          'x-desk-timestamp': timestamp, 'x-desk-signature': signature,
        },
      });
    };
    const projection = await bill();
    assert.equal(projection.statusCode, 200, projection.body);
    assert.equal(projection.json().data.privateNote, undefined);
    assert.equal((await bill('wrong')).statusCode, 403);
    assert.equal((await bill('case1', String(Date.now() - 60000))).statusCode, 403);
    assert.equal((await bill('case1', undefined, 'another')).statusCode, 403);
    permissions = full;
    const lostResponse = await post();
    assert.equal(lostResponse.statusCode, 503, lostResponse.body);
    assert.equal((await read()).json().data.pending.length, 1);
    const recover = await app.inject({
      method: 'POST',
      url: path + '/recover',
      headers: auth(),
      payload: { intentId: payload.intentId },
    });
    assert.equal(recover.statusCode, 200, recover.body);
    assert.equal((await read()).json().data.pending.length, 0);
    const file = await app.inject({
      method: 'GET',
      url: path + '/attachment?caseId=case1&messageId=m1&attachmentId=a1',
      headers: auth(),
    });
    assert.equal(file.statusCode, 200, file.body);
    const mismatch = await app.inject({
      method: 'GET',
      url: path + '/attachment?caseId=case1&messageId=m1&attachmentId=diff',
      headers: auth(),
    });
    assert.equal(mismatch.statusCode, 503);
    assert.equal((await post()).statusCode, 200);
    payload.subject = 'Different';
    assert.equal((await post()).statusCode, 409);
    assert.equal(effects.size, 1);
    const body = {
      accountId,
      actorId: 'agent',
      pairId: 'pair',
      epoch: 1,
      operation: 'referral',
      issuedAt: new Date().toISOString(),
      requestId: randomUUID(),
      payload: { intentId: reviewIntent, caseId: 'case1', reason: 'Review request', reviewMessageId: 'm1', requestedAt: new Date().toISOString() },
    };
    const send = (destination = tenantId, secret = pair.secret) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/desk-bridge/command',
        headers: {
          'x-tenant-id': destination,
          'x-nexus-signature': createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex'),
        },
        payload: body,
      });
    assert.equal((await send('other')).statusCode, 403);
    assert.equal((await send(tenantId, 'wrong')).statusCode, 403);
    const timestamp = body.issuedAt;
    body.issuedAt = new Date(0).toISOString();
    assert.equal((await send()).statusCode, 403);
    body.issuedAt = timestamp;
    body.actorId = 'unmapped';
    assert.equal((await send()).statusCode, 403);
    body.actorId = 'agent';
    body.epoch++;
    assert.equal((await send()).statusCode, 403);
    body.epoch--;
    const first = await send();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal((await send()).statusCode, 409);
    body.requestId = randomUUID();
    assert.equal((await send()).json().referralId, first.json().referralId);
    body.payload.reason = 'Another reason';
    body.requestId = randomUUID();
    assert.equal((await send()).statusCode, 409);
    const queue = path + '/referrals';
    const preview = async () => (await app.inject({ method: 'GET', headers: auth(), url: queue })).json().data;
    const queued = await preview();
    assert.equal(queued.length, 1);
    assert.equal(queued[0].evidence.caseNumber, 'D-42');
    assert.equal(queued[0].evidence.excerpt, 'Please renew');
    assert.equal(queued[0].evidence.buyer, 'Buyer');
    assert(!JSON.stringify(queued).includes('never project'));
    currentReview = randomUUID();
    assert.equal((await preview())[0].evidence, null);
    const decide = () =>
      app.inject({
        method: 'PATCH',
        headers: auth(),
        url: queue + '/' + first.json().referralId,
        payload: { status: 'DECLINED' },
      });
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          headers: auth(),
          url: queue + '/' + first.json().referralId,
          payload: { status: 'ACCEPTED', dealId: 'wrong-deal' },
        })
      ).statusCode,
      403,
    );
    assert.equal((await decide()).statusCode, 200);
    assert.equal((await decide()).statusCode, 409);
    assert.equal((await read()).json().data.review.declined, 1);
    assert.equal(
      (await seed.deskReceipt.findFirstOrThrow({ where: { tenantId, kind: 'REFERRAL' } })).reason,
      null,
    );
    Object.assign(body, { requestId: randomUUID(), operation: 'referrals', payload: { caseId: 'case1' } });
    assert.equal((await send()).json().referrals[0].status, 'DECLINED');
    // A legacy grant uses external, non-CUID account and owner keys. The
    // manager must also reach every account tab the referral panel depends on.
    const originalRole = role;
    const originalPermissions = permissions;
    role = 'SALES_MANAGER';
    permissions = [...ROLE_PERMISSIONS.SALES_MANAGER];
    for (const endpoint of [
      '/accounts/' + accountId,
      '/accounts/' + accountId + '/health',
      '/accounts/' + accountId + '/contacts',
      '/accounts/' + accountId + '/deals',
      '/activities?accountId=' + accountId,
    ]) {
      const result = await app.inject({ method: 'GET', url: '/api/v1' + endpoint, headers: auth() });
      assert.equal(result.statusCode, 200, endpoint + result.body);
    }
    const pipeline = await seed.pipeline.create({ data: { tenantId, name: 'Renewals' } });
    const stage = await seed.stage.create({ data: { tenantId, name: 'Review', pipelineId: pipeline.id, order: 1 } });
    const create = (name: string, changes: Record<string, string> = {}) => app.inject({
      method: 'POST', url: '/api/v1/deals', headers: auth(),
      payload: { name, accountId, ownerId: actorId, amount: 3500, currency: 'USD', pipelineId: pipeline.id,
        stageId: stage.id, expectedCloseDate: new Date(Date.now() + 86400000).toISOString(), ...changes },
    });
    assert.equal((await create('Unmapped', { accountId: 'unmapped' })).statusCode, 403);
    assert.equal((await create('Wrong owner', { ownerId: 'someone-else' })).statusCode, 403);
    assert.equal((await create('Bad stage', { stageId: 'legacy-stage' })).statusCode, 422);
    actor = 'unlisted';
    assert.equal((await create('Unlisted', { ownerId: actor })).statusCode, 403);
    actor = actorId;
    for (const [index, name] of ['Renewal A', 'Renewal B', 'تجديد أ', 'تجديد ب'].entries()) {
      const message = randomUUID();
      currentReview = message.slice(0, 14) + '8' + message.slice(15);
      Object.assign(body, { operation: 'referral', requestId: randomUUID(),
        payload: { intentId: currentReview, caseId: 'renew-' + index, reason: 'Review request',
          reviewMessageId: 'm1', requestedAt: new Date().toISOString() } });
      const receipt = await send();
      assert.equal(receipt.statusCode, 200, receipt.body);
      const created = await create(name);
      assert.equal(created.statusCode, 201, created.body);
      const dealId = created.json().data.id;
      const accept = () => app.inject({ method: 'PATCH', headers: auth(), url: queue + '/' + receipt.json().referralId,
        payload: { status: 'ACCEPTED', dealId } });
      if (index === 0) {
        beforeResponse = async () => {
          await seed.deal.update({ where: { id: dealId }, data: { ownerId: 'replacement' } });
        };
        assert.equal((await accept()).statusCode, 403);
        beforeResponse = undefined;
        await seed.deal.update({ where: { id: dealId }, data: { ownerId: actorId } });
      }
      const accepted = await accept();
      assert.equal(accepted.statusCode, 200, accepted.body);
      assert.equal((await accept()).statusCode, 409);
      const record = await seed.deskReceipt.findFirstOrThrow({ where: { tenantId, id: receipt.json().referralId } });
      assert.equal(record.dealId, dealId);
      assert.equal(record.reviewer, actorId);
      assert.equal(record.status, 'ACCEPTED');
    }
    assert.equal(await seed.deal.count({ where: { tenantId, accountId } }), 4);
    console.log('PASS four mapped legacy renewals, account tabs, unauthorized owners and duplicate decisions');
    role = originalRole;
    permissions = originalPermissions;
    const people = ['one', 'two'].map((s) => ({ contactId: randomUUID(), confirmed: true, firstName: s }));
    await seed.contact.createMany({
      data: people.map((p) => ({
        id: p.contactId,
        tenantId,
        accountId,
        ownerId: actorId,
        firstName: p.firstName,
        lastName: 'Example',
      })),
    });
    const multi = {
      ...pair,
      links: [
        {
          ...pair.links[0],
          requesters: people.map(({ contactId, confirmed }) => ({ contactId, confirmed })),
        },
      ],
    };
    process.env.NEXUS_DESK_BRIDGE = JSON.stringify([multi]);
    assert.equal((await read()).statusCode, 403);
    permissions = [...full, 'contacts:read'];
    const selection = await read();
    assert.equal(selection.statusCode, 200, selection.body);
    assert.equal(selection.json().data.contacts.length, 2);
    assert.equal(selection.json().data.cases, undefined);
    const selected = (contactId: string) =>
      app.inject({ method: 'GET', url: path + '?contactId=' + contactId, headers: auth() });
    assert.equal((await selected('unconfirmed')).statusCode, 403);
    const contactId = people[0]!.contactId;
    const previousRole = role;
    role = 'SALES_REP';
    permissions = ['accounts:read', 'contacts:read'];
    const intake = path + '/intake';
    const picker = () => app.inject({ method: 'GET', url: intake + '?contactId=' + contactId, headers: auth() });
    delete process.env.DESK_SELLER_INTAKE_TENANTS;
    assert.equal((await picker()).statusCode, 403);
    process.env.DESK_SELLER_INTAKE_TENANTS = tenantId;
    assert.equal((await read()).statusCode, 403);
    assert.equal((await picker()).json().data.cases, undefined);
    const request = { ...payload, contactId, intentId: randomUUID() };
    const submit = (body: object) => app.inject({ method: 'POST', url: intake, payload: body, headers: auth() });
    assert.equal((await submit({ ...request, contactId: 'unknown' })).statusCode, 403);
    lost = true;
    assert.equal((await submit(request)).statusCode, 503);
    assert.equal((await picker()).json().data.pending[0].intentId, request.intentId);
    const restored = await app.inject({
      method: 'POST', url: intake + '/recover', headers: auth(), payload: { contactId, intentId: request.intentId },
    });
    assert.deepEqual(restored.json().data, { case: { number: 'D-42' } });
    assert.equal((await submit({ ...request, subject: 'Other' })).statusCode, 409);
    role = 'MARKETING';
    assert.equal((await picker()).statusCode, 403);
    delete process.env.DESK_SELLER_INTAKE_TENANTS;
    role = previousRole;
    permissions = [...full, 'contacts:read'];
    const originalConfig = process.env.NEXUS_DESK_BRIDGE;
    beforeResponse = async () => {
      const changed = JSON.parse(originalConfig!);
      changed[0].secret = randomUUID();
      process.env.NEXUS_DESK_BRIDGE = JSON.stringify(changed);
    };
    assert.equal((await selected(contactId)).statusCode, 403);
    process.env.NEXUS_DESK_BRIDGE = originalConfig;
    beforeResponse = async () => {
      await seed.account.update({ where: { id: accountId }, data: { deletedAt: new Date() } });
    };
    assert.equal((await selected(contactId)).statusCode, 403);
    await seed.account.update({ where: { id: accountId }, data: { deletedAt: null } });
    beforeResponse = undefined;
    const summary = await selected(contactId);
    assert.equal(summary.statusCode, 200, summary.body);
    assert.equal(summary.json().data.pending.length, 0);
    assert.equal(summary.json().data.deskExpiresAt, deskExpiresAt);
    assert.equal(summary.json().data.expiresAt, deskExpiresAt);
    Object.assign(body, { requestId: randomUUID(), operation: 'account', payload: { contactId } });
    assert.equal((await send()).json().contactId, contactId);
    await seed.contact.update({ where: { id: contactId }, data: { isActive: false } });
    assert.equal((await selected(contactId)).statusCode, 403);
    body.requestId = randomUUID();
    assert.equal((await send()).statusCode, 403);
    assert.equal((await selected(people[1]!.contactId)).statusCode, 200);
    await seed.contact.update({ where: { id: contactId }, data: { isActive: true, deletedAt: new Date() } });
    assert.equal((await selected(contactId)).statusCode, 403);
    body.requestId = randomUUID();
    assert.equal((await send()).statusCode, 403);
    assert.equal((await selected(people[1]!.contactId)).statusCode, 200);
    process.env.NEXUS_DESK_BRIDGE = JSON.stringify([pair]);
    const unlink = () =>
      app.inject({
        method: 'POST',
        url: path + '/disconnect',
        headers: auth(),
        payload: { confirmAccountId: accountId },
      });
    assert.equal((await unlink()).statusCode, 403);
    permissions = ['*'];
    const revoked = await unlink();
    assert.equal(revoked.statusCode, 200, revoked.body);
    const afterUnlink = await app.inject({ method: 'GET', url: '/api/v1/accounts/' + accountId, headers: auth() });
    assert.equal(afterUnlink.statusCode, 403);
    assert.equal((await bill()).statusCode, 403);
    assert.equal((await read()).statusCode, 403);
    body.requestId = randomUUID();
    assert.equal((await send()).statusCode, 403);
    pair.epoch++;
    pair.links[0].crmActors = [];
    process.env.NEXUS_DESK_BRIDGE = JSON.stringify([pair]);
    assert.equal((await read()).statusCode, 403);
    pair.links[0].crmActors = [actorId];
    pair.expiresAt = new Date(0).toISOString();
    process.env.NEXUS_DESK_BRIDGE = JSON.stringify([pair]);
    // Pair expiry is an operational outage. The revoked actor above remains forbidden.
    const expired = await read();
    assert.equal(expired.statusCode, 503);
    assert.equal(expired.json().data, undefined);
    assert.doesNotMatch(expired.body, /"(contacts|cases|priorities|requesters)"\s*:/);
    console.log(
      'PASS isolated CRM HTTP, scoped PostgreSQL, signed requests, lost reply, referral review, expiry',
    );
  } finally {
    globalThis.fetch = saved;
    await app.close();
    await seed.deskReceipt.deleteMany({ where: { tenantId } });
    await seed.deal.deleteMany({ where: { tenantId } });
    await seed.pipeline.deleteMany({ where: { tenantId } });
    await seed.contact.deleteMany({ where: { tenantId } });
    await seed.account.deleteMany({ where: { tenantId } });
    await seed.$disconnect();
    await db.$disconnect();
    await cache.disconnect();
  }
}
exercise().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
