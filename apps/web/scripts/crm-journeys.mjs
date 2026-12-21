// Run from apps/web after pnpm build with node scripts/crm-journeys.mjs.
// Every network boundary is local or intercepted. No credentials or running services needed.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import next from 'next';

const host = '127.0.0.1';
const listen = async server => {
  server.listen(0, host);
  await once(server, 'listening');
  return 'http://' + host + ':' + server.address().port;
};
const out = '../../.codex-logs/phase-checks';
await mkdir(out, { recursive: true });
let decisions = 0;
const fixture = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const send = data => res.end(JSON.stringify({ success: true, data }));
  if (req.url === '/portal/c0000000000000000000valid/accept' && req.method === 'POST') {
    const confirmed = ++decisions > 1;
    return send({ accepted: confirmed, statusFlipped: confirmed });
  }
  if (req.url === '/portal/c0000000000000000000empty' || req.url === '/portal/c0000000000000000000valid') {
    return send({ entityType: 'QUOTE', branding: {}, entityData: req.url.endsWith('empty') ? null : {
      status: 'SENT', version: 1, quoteNumber: 'Q-142', currency: 'EGP', subtotal: 440000,
      total: 440000, lineItems: [{ name: 'Renewal', unitPrice: 440000, quantity: 1, total: 440000 }],
    } });
  }
  const target = new URL(req.url, 'http://localhost');
  if (target.pathname.startsWith('/api/v1/')) {
    if (req.headers.authorization !== 'Bearer qa-session' || (!target.pathname.startsWith('/api/v1/import') && req.headers['x-tenant-id'] !== 'demo')) {
      res.writeHead(403);
      return res.end('{"success":false}');
    }
    if (target.pathname === '/api/v1/import/crm/accounts/preview' && req.method === 'POST') {
      sent('importPreview');
      return send({ duplicates: [], totalRows: 2 });
    }
    if (target.pathname === '/api/v1/import/crm/accounts' && req.method === 'POST') {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      const { fieldMap, csvBase64 } = JSON.parse(payload);
      if (fieldMap.name !== 'name' || !Buffer.from(csvBase64, 'base64').toString().includes('Example')) {
        res.writeHead(400);
        return res.end('{"success":false,"error":{"message":"Unexpected mapping or upload"}}');
      }
      if (sent('upload') === 1) {
        res.writeHead(502);
        return res.end('{"success":false,"error":{"message":"Fixture failure"}}');
      }
      return send({ id:'j1' });
    }
    if (target.pathname === '/api/v1/import/jobs/j1') return send({ id:'j1', status:'COMPLETED',
      totalRows:2, imported:1, failed:1, errors:[{ row:3, error:'Missing name' }] });
    if (target.pathname === '/api/v1/reports/performance') {
      sent('reports');
      if (counters.denyReports) {
        res.writeHead(403);
        return res.end('{"success":false}');
      }
      return send({ performance: [{ id:'r1', date:today, customer:'Fixture company', customerSubtitle:'Renewal',
        currency:'EGP', ownerId:'user', ownerName:'Salma', dealValue:440000, status:'CLOSED WON' }], territory: [] });
    }
    if (target.pathname === '/api/v1/forecast') return send({ baseCurrency:'EGP', pipeline:12200, committed:400, stages:[] });
    if (target.pathname === '/api/v1/forecast-overrides' && req.method === 'PUT') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { periodKey, managerOverride, repId, note } = JSON.parse(body);
      if (repId !== 'rep-2' || !note) { res.writeHead(400); return res.end('{}'); }
      counters.override = periodKey;
      counters.value = managerOverride;
      return send({});
    }
    if (target.pathname === '/api/v1/forecast-overrides/team-summary') {
      counters.period = target.searchParams.get('periodKey');
      const override = counters.period === counters.override ? counters.value : null;
      return send({ baseCurrency:'EGP', coverageCheck:{ expected:1, missing:[] },
        reps:[{ repId:'rep-2', repName:'Salma', submitted:true, repCommit:600, override,
          adjustmentDelta:override == null ? 0 : override - 600, finalForecast:override ?? 600,
          overrideNote:'Confirmed expansion', adjustedBy:override == null ? null : 'manager-1', adjustedAt:'2026-12-01T10:00:00Z', attainment:null }],
        totals:{repTotal:600,managerTotal:override ?? 600} });
    }
  }
  res.writeHead(404);
  res.end('{}');
});
process.env.PORTAL_SERVICE_URL = await listen(fixture);
process.env.DATA_SERVICE_URL = process.env.CRM_SERVICE_URL = process.env.PLANNING_SERVICE_URL = process.env.REPORTING_SERVICE_URL = process.env.PORTAL_SERVICE_URL;
process.env.NODE_ENV = 'production';
process.env.NEXT_TELEMETRY_DISABLED = '1';
const server = createServer();
const base = await listen(server);
const app = next({ dev: false, hostname: host, port: server.address().port });
let browser;
const failures = [];
let pilotCase = '';
let contractOwner = 'user';
const counters = {};
const sent = key => counters[key] = (counters[key] || 0) + 1;
const today = new Date().toISOString();
const paged = data => ({ data, page: 1, limit: 100, totalPages: 1, total: data.length });
try {
  await app.prepare();
  server.on('request', app.getRequestHandler());
  browser = await chromium.launch();
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(Number(process.env.JOURNEY_TIMEOUT_MS || 30000));
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await ctx.addInitScript(() => localStorage.setItem('nexus_cookie_consent', 'rejected'));
  await ctx.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const method = req.method();
    const raw = (json, status = 200) => route.fulfill({ status, json });
    const ok = data => raw({ success: true, data });
    const reject = () => raw({ success: false, error: { message: 'Fixture failure' } }, 502);
    if (p === '/api/auth/session/refresh') return ok({});
    if (url.origin === base && !p.startsWith('/api/') && !p.startsWith('/bff/')) return route.continue();
    if (url.origin === base && p === '/api/portal/c0000000000000000000valid') return route.continue();
    if (pilotCase && p.endsWith('/users')) return ok(paged([
      { id: 'user', firstName: 'Salma', lastName: 'Ali', isActive: true },
      { id: 'new-owner', firstName: 'Hana', lastName: 'Mina', isActive: true },
    ]));
    if (pilotCase === 'handoff' && p.endsWith('/contracts')) return ok(paged([{
      id: 'c1', version: 4, name: 'Service renewal', status: 'ACTIVE', ownerId: contractOwner,
      currency: 'EGP', totalValue: 5000, endDate: today, renewalNoticeDays: 30,
    }]));
    if (pilotCase === 'handoff' && p.endsWith('/contracts/c1') && method === 'PATCH') {
      const body = req.postDataJSON();
      if (body.expectedVersion !== 4 || body.ownerId !== 'new-owner') return reject();
      contractOwner = body.ownerId;
      return ok({ id: 'c1', ownerId: contractOwner });
    }
    if (pilotCase === 'team' && /\/(quotes|orders)$/.test(p))
      return ok({ ...paged([]), hierarchyUnavailable: sent(p) === 1 });
    if (pilotCase === 'callback' && p.endsWith('/notifications') && url.searchParams.get('callbacks'))
      return ok({ ...paged([]), callbacks: { more: false, items: [
        { id: 'callback-1', title: 'Call Hana', dueAt: today, status: 'missed', sentAt: null },
      ] } });
    if (pilotCase === 'sla' && p.endsWith('/leads')) return ok({ ...paged([]),
      summary: { counts: {}, deadlineConfigured: true, sla: url.searchParams.has('sla') ? {
        onTime: 3, late: 1, overdue: 1, pending: 0, unknown: 0, noDeadline: 0, closedUntouched: 0,
        contacted: 4, responded: 1,
      } : undefined } });
    if (p.endsWith('/whatsapp/window')) return ok({ state: 'SessionOpen24h' });
    if (p.endsWith('/whatsapp/send')) {
      assert.equal(route.request().postDataJSON().text, 'Please confirm');
      return sent('/whatsapp/send') === 1 ? reject() : ok({ messageId: 'accepted' });
    }
    if (p === '/api/email/send') {
      return sent(p) === 1 ? reject() : ok({ messageId: 'accepted' });
    }
    if (url.origin === base && p.startsWith('/api/data/imports')) return route.continue();
    if (p.endsWith('/workflows/w1/test-run')) {
      sent('preview');
      return ok({ reason: 'Preview complete', steps: [{ nodeId: 'n1', type: 'EMAIL', detail: 'Simulated recipient' }] });
    }
    if (p.endsWith('/groups/g1/dismiss')) { sent('dismiss'); return ok({}); }
    if (url.origin === base && ['/api/crm/forecast', '/api/reports/performance',
      '/api/planning/forecast-overrides', '/api/planning/forecast-overrides/team-summary'].includes(p)) return route.continue();
    if (p.endsWith('/leads/qa-lead/convert')) {
      counters.conversion = req.postDataJSON();
      return ok({ dealId:'qa-deal', contactId:'qa-contact', accountId:'qa-account' });
    }
    if (p.endsWith('/quotes/qa-quote/convert-order')) {
      sent('order');
      return ok({ id:'qa-order', quoteId:'qa-quote' });
    }
    if (p.endsWith('/payment-schedule')) return ok(null);
    if (p.endsWith('/quotes/qa-quote/actions')) return ok({ version:1, allowed:['CONVERT_TO_ORDER'], blocked:{}, signaturePending:false });
    if (p.endsWith('/quotes/qa-quote')) return ok({ id:'qa-quote', version:1, accountId:'a0', contactId:'x', quoteNumber:'Q-142', status:'ACCEPTED', currency:'EGP', subtotal:440000, total:440000, lineItems:[], createdAt:today });
    if (p.endsWith('/leads/qa-lead')) return ok({ id:'qa-lead', company:'Fixture company', firstName:'QA',
      lastName:'Customer', status:'QUALIFIED', email:'qa@example.test', ownerId:'user', createdAt:today });
    if (p.endsWith('/pipelines')) return ok([{ id:'p1', name:'Egypt sales', currency:'EGP', isActive:true, isDefault:true }]);
    if (p.endsWith('/pipelines/p1/stages')) return ok([
      { id:'lost', pipelineId:'p1', name:'Lost', order:0, isLost:true },
      { id:'st1', pipelineId:'p1', name:'Discovery', order:1 },
    ]);
    if (p.endsWith('/activities/task-qa/complete') && method === 'POST') {
      counters.followUp = req.postDataJSON().followUp;
      return ok({ id:'task-qa', subject:'Call the buyer', type:'TASK', status:'COMPLETED' });
    }
    if (p === '/api/reports/manager') {
      if (counters.ledgerDown) return reject();
      const period = url.searchParams.get('period');
      const seller = { rep:'Noor', pipeline:5100, weighted:900, best:900, quota:100, quotaCurrency:'EGP',
        commit:600, adjustment:110, finalForecast:710, actual:145, attainment:145, gap:0 };
      return ok({ period, asOf:today, readAt:today, source:'CRM and planning', coverage:'complete', fxAsOf:today,
        baseCurrency:'EGP', excludedFx:counters.fxDown ? 1 : 0,
        degradedReasons:counters.fxDown ? ['Missing exchange rates'] : [], unassigned:[], forecast:[
          { ...seller, repId:'seller-a', actual:20, attainment:20, gap:80 }, { ...seller, repId:'seller-b',
            ...(counters.fxDown ? { actual:null, attainment:null, reason:'Missing FX for won deals' } : {}) }],
        pace:{ start:period+'-01T00:00:00.000Z', end:period+'-28T23:59:59.999Z', expected:90, total:20, elapsed:18 },
        population:{owners:2,eligible:2,excluded:0}, bands:{onTrack:1,atRisk:0,behind:1}, attainment:82.5,
        coaching:[{ repId:'seller-a',rep:'Noor', deviation:'20% achieved against 90% expected' }], pipelineRisk:[] });
    }
    if (p === '/api/forecast/deals') {
      return route.fulfill({ status:200, headers:{ 'X-Has-Next-Page':'false' },
        json:Array.from({ length:51 }, (_,i) => ({ id:'op'+i, name:'Opportunity '+(i+1), amount:100, currency:'EGP' })) });
    }
    if (p.endsWith('/activities')) {
      if (method === 'POST') {
        const task = { ...req.postDataJSON(), id:'coaching', status:'PLANNED', createdAt:today };
        counters.coaching = task;
        return ok(task);
      }
      if (url.searchParams.get('ownerId') === 'seller-b') return ok({ ...paged([]), total:101 });
      if (url.searchParams.has('dealIds')) return ok(paged([]));
      if (counters.coaching && url.searchParams.get('type') === 'TASK') return ok(paged([counters.coaching]));
      const next = counters.followUp;
      const task = { type:'TASK', ownerId:'user', status:'PLANNED', createdAt:today, updatedAt:today };
      const original = { ...task, id:'task-qa', subject:'Call the buyer', dueDate:today };
      return ok(paged(next ? [{...original,status:'COMPLETED'},
        {...task,id:'task-follow',subject:next.subject,dueDate:next.dueDate}] : [original]));
    }
    if (p.endsWith('/tickets/ticket-qa')) return ok({ id:'ticket-qa', number:'SUP-1', tags:[], slaBreached:false, reopenCount:0, subject:'Sample ticket',
      status:'OPEN', priority:'MEDIUM', channel:'EMAIL', description:'QA', createdAt:today, updatedAt:today });
    if (p.endsWith('/tickets/ticket-qa/comments')) {
      const comments = counters.comments ??= [];
      if (method === 'GET') return ok(comments);
      if (method === 'POST') {
        const comment = { id:'reply-' + comments.length, authorId:'user', createdAt:today, ...req.postDataJSON() };
        comments.push(comment);
        return ok(comment);
      }
    }
    if (method !== 'GET') {
      if (!p.includes('telemetry')) errors.push('Unexpected mutation ' + p);
      return reject();
    }
    if (p === '/api/email/connection') return raw({ connected: true });
    if (p === '/api/email/inbox') return raw([]);
    if (p === '/api/onboarding') return raw({ canManage: true, completed: false, steps: { profile: true, pipeline: true } });
    if (p.endsWith('/company')) return ok({ id: 'biz', name: 'Cairo Testing', industry: 'Services' });
    if (p === '/api/contacts') return ok(paged([{ id: 'x', firstName: 'Example', lastName: 'Customer', mobile: '+15550100' }]));
    if (p.endsWith('/workflows')) return ok(paged([{ id: 'w1', name: 'Won notification', trigger: 'deal.won', updatedAt: today }]));
    if (p.endsWith('/dedup/groups')) return ok({ total: counters.dismiss ? 0 : 1, groups: counters.dismiss ? [] : [{
      id: 'g1', confidence: 95, records: ['c1','c2'].map(recordId => ({ recordId, data: { id: recordId, firstName: 'Salma', lastName: 'Ali' } })),
    }] });
    if (p.endsWith('/invoices')) return ok({ ...paged([{id:'i1',invoiceNumber:'INV-101',status:'PARTIAL',accountId:'a0',
      total:'1000',paidAmount:'400',currency:'EGP',createdAt:today,dueDate:today}]),
      balances: [{ currency: 'EGP', outstanding: '600', collected: '400' }] });
    if (p.endsWith('/deals')) {
      const n = Number(url.searchParams.get('page') || 1);
      const deals = Array.from({ length: n === 2 ? 1 : 100 }, (_,i) => ({
        id: 'd'+n+'-'+i, name: 'Sale '+i, amount: n === 2 ? '50000' : '1', currency:'EGP', pipelineId:'p1',
        stageId:'st1', stage:{ name:'Discovery' }, status:'OPEN', ownerId:'user', expectedCloseDate:today, updatedAt:today,
      }));
      return ok({ ...paged(deals), page: n, totalPages:2, total:101 });
    }
    if (/\/(accounts|users|activities|notifications)$/.test(p)) return ok(paged([]));
    if (p.startsWith('/api/') || p.startsWith('/bff/') || url.origin !== base) return ok([]);
    return route.continue();
  });
  const go = async path => { await page.goto(base + path, { waitUntil: 'domcontentloaded' }); };
  const click = name => page.getByRole('button', { name, exact: typeof name === 'string' }).first().click();
  const see = async text => page.getByText(text).first().waitFor();
  const check = async (name, action) => {
    if (process.env.JOURNEYS && !new RegExp(process.env.JOURNEYS).test(name)) return;
    errors.length = 0;
    try {
      await action();
      assert.deepEqual(errors, []);
      console.log('PASS', name);
    } catch (e) {
      console.error('FAIL', name, e.message.slice(0,450), (await page.locator('body').innerText().catch(() => '')).slice(-500));
      failures.push(name);
    }
    await page.screenshot({ path: out + '/' + name + '.png' });
  };
  await check('protected-portal-settings', async () => {
    const response = await ctx.request.get(base + '/portal/settings', { maxRedirects: 0 });
    assert.equal(response.status(), 307);
    assert.equal(new URL(response.headers().location, base).pathname, '/login');
  });
  await check('signed-out-quote', async () => {
    await go('/portal/c0000000000000000000valid');
    await see(/EGP.*440,000/);
    await click('Accept Quote');
    await see(/Confirmation from Finance is pending/);
    await click(/Retry acceptance/);
    await see('Quote accepted.');
    assert.equal(decisions, 2);
  });
  await check('missing-quote', async () => {
    await go('/portal/c0000000000000000000empty');
    await page.locator('h1').waitFor();
    assert.equal(await page.getByRole('button', { name: /Accept Quote|Reject Quote/ }).count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /Grand total/);
  });
  await ctx.addCookies([{ url:base, name:"nexus_token", value:"qa-session", httpOnly:true }]);
  await ctx.addCookies(['nexus_session', 'nexus_onboarding_seen'].map(name => ({ url: base, name, value: '1' })));
  await ctx.addInitScript(() => {
    sessionStorage.setItem('nexus-auth', JSON.stringify({ state: {
      tenantId: 'demo', userId: 'user', email: 'salma@example.test', displayName: 'Salma Ali',
      permissions: ['*'], roles: ['SUPER_ADMIN'],
    }, version: 0 }));
  });
  await check('pilot-team-retry', async () => {
    pilotCase = 'team';
    for (const path of ['/quotes', '/orders']) {
      await go(path);
      await see('The team hierarchy is unavailable');
      await click('Retry team lookup');
      await page.getByText('The team hierarchy is unavailable').waitFor({ state: 'hidden' });
    }
  });
  await check('pilot-callback-inbox', async () => {
    pilotCase = 'callback';
    await go('/notifications');
    await see('Call Hana');
    await see('Alert missed');
  });
  await check('pilot-sla', async () => {
    pilotCase = 'sla';
    await go('/leads');
    await click('Show first-touch SLA');
    await see('60% on time');
    await see('4 with outreach');
  });
  await check('pilot-renewal-transfer', async () => {
    pilotCase = 'handoff';
    await go('/contracts');
    await click('Transfer renewal');
    const row = page.getByRole('row').filter({ hasText: 'Service renewal' });
    await row.getByPlaceholder('Search owner…').click();
    await page.getByRole('option', { name: /Hana Mina/ }).click();
    await click('Confirm transfer');
    await row.getByRole('cell', { name: /Hana Mina.*Transfer renewal/ }).waitFor();
    await page.reload();
    await row.getByRole('cell', { name: /Hana Mina.*Transfer renewal/ }).waitFor();
    await page.getByLabel('Assigned to me').check();
    await row.waitFor({ state: 'hidden' });
    assert.equal(contractOwner, 'new-owner');
  });
  pilotCase = '';
  await check('email-retry', async () => {
    await go('/inbox');
    await click('Compose');
    await page.getByPlaceholder('To', { exact: true }).fill('qa@example.test');
    await page.getByPlaceholder('Subject').fill('Renewal');
    const editor = page.locator('[contenteditable=true]').last();
    await editor.fill('Keep my draft');
    await click('Send');
    await see(/Delivery unconfirmed/);
    await see('Keep my draft');
    assert.equal(await page.getByPlaceholder('To', { exact: true }).inputValue(), 'qa@example.test');
    assert.equal(await page.getByPlaceholder('Subject').inputValue(), 'Renewal');
    await page.screenshot({ path: out + '/email-unconfirmed.png' });
    await click('Send');
    await page.getByText('New Email', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(counters['/api/email/send'], 2);
  });
  await check('whatsapp-retry', async () => {
    await go('/messages/whatsapp');
    await page.getByText('Example Customer', { exact: true }).first().click();
    const draft = page.getByPlaceholder('Type a message…');
    await draft.fill('Please confirm');
    await click('Send message');
    await page.getByRole('alert').filter({ hasText: /Fixture failure|could not be sent|Delivery unconfirmed|failed/i }).first().waitFor();
    assert.equal(await draft.inputValue(), 'Please confirm');
    await page.screenshot({ path: out + '/whatsapp-unconfirmed.png' });
    await click('Send message');
    await see('Message sent.');
    assert.equal(await draft.inputValue(), '');
    assert.equal(counters['/whatsapp/send'], 2);
  });
  await check('csv-rejection-and-partial', async () => {
    await go('/settings/migration');
    await click(/CSV or Excel/);
    await click(/Accounts/);
    await click(/Next: Upload File/);
    await page.locator('input[type=file]').setInputFiles({
      name: 'accounts.csv', mimeType: 'text/csv', buffer: Buffer.from('name,website\nExample,https://example.test\n,https://unknown.test'),
    });
    await click('Preview Import');
    await click('Start Import');
    assert.equal(counters.importPreview, 1);
    await see('Fixture failure');
    assert.equal(await page.getByText('Import complete').count(), 0);
    await click('Start Import');
    await see('Partially imported');
    const download = page.waitForEvent('download');
    await click('Download rejected rows');
    assert.match((await download).suggestedFilename(), /rejected\.csv/);
  });
  await check('lead-conversion', async () => {
    await go('/leads/qa-lead');
    await click('Conversion');
    await click('Convert lead');
    await page.waitForURL('**/deals/qa-deal');
    assert.equal(counters.conversion.stageId, 'st1');
    assert.equal(counters.conversion.pipelineId, 'p1');
    assert.equal(counters.conversion.createDeal, true);
  });
  await check('quote-to-order', async () => {
    await go('/quotes/qa-quote');
    await click('Convert to order');
    await page.waitForURL('**/orders/qa-order');
    assert.equal(counters.order, 1);
  });
  await check('invoice-balance', async () => {
    await go('/invoices');
    await see(/EGP.*600/);
    await see(/EGP.*400/);
  });
  await check('workflow-simulation', async () => {
    await go('/settings/workflows');
    await click('Preview');
    await click('Preview path');
    await see('Simulated recipient');
    assert.equal(counters.preview, 1);
  });
  await check('duplicates', async () => {
    await go('/contacts/duplicates');
    await click('Review merge');
    await see('Confirm merge');
    await click('Cancel');
    await click('Not duplicates');
    await page.getByRole('button', { name: 'Not duplicates' }).waitFor({ state: 'hidden' });
    assert.equal(counters.dismiss, 1);
  });
  await check('dashboard-and-register', async () => {
    await go('/dashboard');
    await see('50,100');
    await page.getByRole('link', {name:'View open pipeline'}).click();
    await page.waitForURL('**/deals?**');
    await see(/101 deals|of 101/);
    await see(/50,100.*across all pages/);
  });
  await check('task-follow-up', async () => {
    await go('/dashboard');
    await click('My day');
    await click('Schedule a follow-up');
    await page.getByLabel('Follow-up task').fill('Confirm the meeting');
    const day = await page.getByLabel('Due date', { exact:true }).inputValue();
    await page.getByLabel('Callback time').fill('15:00');
    await page.getByLabel('Customer time zone').fill('Asia/Riyadh');
    await click('Complete and schedule');
    await see(/Follow-up scheduled/);
    await page.getByRole('heading', { name:'Tomorrow' }).waitFor();
    await page.getByRole('button', { name:/Confirm the meeting/ }).waitFor();
    assert.equal(counters.followUp.subject, 'Confirm the meeting');
    assert.equal(counters.followUp.dueDate, day + 'T12:00:00.000Z');
    assert.ok(counters.followUp.requestId);
    const undo = page.getByRole('button', { name:'Undo', exact:true });
    await undo.waitFor();
    assert.equal(await undo.evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
  });
  await check('ticket-visibility', async () => {
    await go('/tickets/ticket-qa');
    await click('Comments');
    await page.getByLabel('Public reply text').fill('Your request was received');
    await page.getByLabel('Internal note', { exact:true }).check();
    await page.getByLabel('Internal note text').fill('Only agents should see this');
    await click('Save internal note');
    await see('Internal note saved');
    await page.getByLabel('Internal note', { exact:true }).uncheck();
    assert.equal(await page.getByLabel('Public reply text').inputValue(), 'Your request was received');
    await click('Post public reply');
    await see('Public reply saved · Delivery unconfirmed');
    await page.getByText('Your request was received', { exact:true }).waitFor();
    await page.getByText('Only agents should see this', { exact:true }).waitFor();
    assert.deepEqual(counters.comments.map(c => c.isInternal), [true, false]);
  });
  await check('forecast-override', async () => {
    await go('/forecast');
    await see(/EGP.*12,200/);
    const field = page.getByLabel('Override for Salma');
    await field.fill('710');
    await field.blur();
    assert.notEqual(counters.value, 710);
    await page.getByLabel('Reason for Salma').fill('Confirmed expansion');
    await click('Save override');
    await see('Override saved');
    assert.match(counters.override, /^\d{4}-Q[1-4]$/);
    assert.equal(counters.override, counters.period);
    await page.reload();
    await field.waitFor();
    assert.equal(await field.inputValue(), '710');
    await see(/manager-1.*Confirmed expansion/);
    await see(/\+EGP.*110/);
  });
  await check('seller-ledger-coaching', async () => {
    await go('/reports/manager?period=2027-02');
    await see('145%');
    await page.locator('a[href*="/reports/rep/seller-b?period=2027-02"]').first().click();
    await see('Noor · seller-b');
    await see(/Visible activities.*101/);
    await see(/Visible open deals.*51/);
    await see('145%');
    await see(/EGP.*5,100/);
    await page.getByLabel(/Only deals without/).check();
    await see('Opportunity 51');
    await page.getByRole('link', { name:'Back to Manager Dashboard' }).click();
    await page.getByRole('link', { name:'Schedule coaching' }).click();
    await see(/Seller seller-a.*Manager user/);
    await page.getByRole('dialog').getByRole('button', { name:'Create task' }).click();
    await page.getByRole('cell', { name:/Coaching with Noor/ }).waitFor();
    assert.equal(counters.coaching.entityId, 'seller-a');
    assert.equal(counters.coaching.ownerId, 'user');
    assert.equal(counters.coaching.customFields.period, '2027-02');
    assert.equal(counters.coaching.description.includes('20% achieved'), true);
    await page.reload();
    await page.getByRole('cell', { name:/Coaching with Noor/ }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
  });
  await check('seller-coverage-errors', async () => {
    counters.fxDown = true;
    await go('/reports/rep/seller-b?period=2027-02');
    await see('Missing FX for won deals');
    await see('Missing exchange rates');
    await see('Unavailable');
    assert.equal(await page.getByText('145%').count(), 0);
    counters.fxDown = false;
    counters.ledgerDown = true;
    await click('Refresh');
    await see('Manager report unavailable.');
    assert.equal(await page.getByText('0%').count(), 0);
    counters.ledgerDown = false;
  });
  await check('restored-reports', async () => {
    await go('/reports');
    await see('Fixture company');
    await page.reload();
    await see('Fixture company');
    assert.ok(counters.reports >= 2);
  });
  await check('report-access', async () => {
    counters.denyReports = true;
    await go('/reports');
    await see('Your role cannot view this report.');
    assert.equal(await page.getByText('No sales performance records').count(), 0);
    counters.denyReports = false;
  });
  await check('setup-resume', async () => {
    await go('/onboarding');
    await see('Invite your team');
    await go('/onboarding?step=profile');
    await page.locator('input[value="Cairo Testing"]').waitFor();
    await go('/onboarding?step=import');
    await see('Import your existing data');
  });
  if (failures.length) throw new Error('Failed journeys: ' + failures.join(', '));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.close();
  fixture.close();
  await app.close();
}
