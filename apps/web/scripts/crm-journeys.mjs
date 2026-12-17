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
      const { periodKey, managerOverride, repId } = JSON.parse(body);
      if (repId !== 'rep-2') { res.writeHead(400); return res.end('{}'); }
      counters.override = periodKey;
      counters.value = managerOverride;
      return send({});
    }
    if (target.pathname === '/api/v1/forecast-overrides/team-summary') {
      counters.period = target.searchParams.get('periodKey');
      const override = counters.period === counters.override ? counters.value : null;
      return send({ reps:[{ repId:'rep-2', repName:'Salma', submitted:true, weightedCommit:400, override, attainment:null }],
        totals:{repTotal:400,managerTotal:override ?? 400} });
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
    if (p.endsWith('/activities')) {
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
    await click(/Generic CSV/);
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
    const day = await page.getByLabel(/Due date · 10 am/).inputValue();
    await click('Complete and schedule');
    await see(/Follow-up scheduled/);
    await page.getByRole('heading', { name:'Tomorrow' }).waitFor();
    await page.getByRole('button', { name:/Confirm the meeting/ }).waitFor();
    assert.equal(counters.followUp.subject, 'Confirm the meeting');
    assert.ok(counters.followUp.dueDate.startsWith(day));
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
    await field.fill('950');
    await field.blur();
    await see('Override saved');
    assert.match(counters.override, /^\d{4}-Q[1-4]$/);
    assert.equal(counters.override, counters.period);
    await page.reload();
    await field.waitFor();
    assert.equal(await field.inputValue(), '950');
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
