// Run pnpm exec tsx scripts/qa/enterprise-roles.mjs after building the web app.
// Fixtures model explicit API responses, including partial failure and recovery.
import { createRequire } from 'node:module';
const require = createRequire(process.cwd() + '/apps/web/package.json');
const { chromium } = require('playwright');
const next = require('next');
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

const host = '127.0.0.1';
const listen = async (server) => {
  server.listen(0, host);
  await once(server, 'listening');
  return 'http://' + host + ':' + server.address().port;
};
process.env.NODE_ENV = 'production';
process.env.NEXT_TELEMETRY_DISABLED = '1';
const server = createServer();
const base = await listen(server);
const app = next({
  dir: process.env.QA_WEB_BUILD_DIR || process.cwd() + '/apps/web',
  dev: false,
  hostname: host,
  port: server.address().port,
});
let browser;

const today = new Date().toISOString();
const paged = (data) => ({ data, page: 1, limit: 100, totalPages: 1, total: data.length });
try {
  await app.prepare();
  server.on('request', app.getRequestHandler());
  browser = await chromium.launch(process.env.QA_SYSTEM_CHROME === '1' ? { channel: 'chrome' } : {});

  const { ROLE_PERMISSIONS, checkPermission } = await import('../../packages/service-utils/src/rbac.ts');
  assert.equal(Object.keys(ROLE_PERMISSIONS).length, 8);
  for (const [role, permissions] of Object.entries(ROLE_PERMISSIONS)) {
    const sales = checkPermission(permissions, 'deals:read');
    const writable =
      checkPermission(permissions, 'activities:create') && checkPermission(permissions, 'activities:read');
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      viewport: role === 'SALES_REP' ? { width: 390, height: 844 } : { width: 1366, height: 900 },
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    const errors = [],
      writes = [];
    let navigationReads = 0;
    let task = null;
      rescheduled = null,
      reads = 0,
      expense = null,
      reversal = null;
    page.on('pageerror', (e) => errors.push(e.message));
    await ctx.addCookies(
      ['nexus_token', 'nexus_session', 'nexus_onboarding_seen'].map((name) => ({
        url: base,
        name,
        value: '1',
      })),
    );
    await ctx.addInitScript(
      ({ role, permissions }) => {
        localStorage.setItem('nexus_cookie_consent', 'rejected');
        sessionStorage.setItem(
          'nexus-auth',
          JSON.stringify({
            version: 0,
            state: {
              tenantId: 'qa',
              userId: 'user',
              email: 'test@example.test',
              displayName: 'Sales QA',
              roles: [role],
              permissions,
            },
          }),
        );
      },
      { role, permissions },
    );
    await ctx.route('**/*', async (route) => {
      const req = route.request(),
        url = new URL(req.url()),
        p = url.pathname;
      const ok = (data) => route.fulfill({ json: { success: true, data } });
      if (url.origin !== base) return route.abort();
      if (!p.startsWith('/api/') && !p.startsWith('/bff/')) return route.continue();
      if (p === '/bff/auth/me/workspace-navigation') {
        navigationReads++;
        return ok({ termDeals: 'Deals' });
      }
      if (p === '/api/auth/session/refresh') return ok({});
      if (p === '/api/onboarding') return route.fulfill({ json: { completed: true, steps: {} } });
      if (p === '/api/crm/forecast')
        return ok({ baseCurrency: 'KWD', pipeline: 95, weighted: 40, committed: 25, closed: 12, stages: [] });
      if (p === '/api/deals' && url.searchParams.get('projection') === 'inspection') {
        reads++;
        const b = {
          observedAt: '2025-01-01',
          amount: '100.125',
          probability: 50,
          currency: 'KWD',
          status: 'OPEN',
          expectedCloseDate: '2025-01-02',
        };
        return ok(
          paged([
            {
              ...b,
              id: 'd1',
              name: 'Hardware renewal',
              ownerId: 'user',
              baseline: b,
              amount: '95.001',
              ownerChanged: false,
            },
          ]),
        );
      }
      if (p.endsWith('/custom-modules'))
        return ok([{ id: 'mod', apiName: 'claims', label: 'Claim', pluralLabel: 'Claims', isActive: true }]);
      if (p.endsWith('/mod/fields'))
        return ok(
          Array.from({ length: 40 }, (_, n) => ({
            id: 'f' + n,
            label: 'Column ' + n,
            apiName: 'col' + n,
            type: 'TEXT',
          })),
        );
      if (p.endsWith('/mod/records'))
        return ok(paged([{ id: 'row', values: { col0: 'A1', col39: 'Last column value' } }]));
      if (p.endsWith('/mod/column-views'))
        return ok({
          canShare: role === 'SUPER_ADMIN',
          views: [
            {
              id: 'vl',
              version: 1,
              fieldIds: ['f39', 'f0'],
              shared: true,
              name: 'Desk view',
              changed: false,
            },
          ],
        });
      if (p.endsWith('/expenses')) {
        const entry = req.postDataJSON();
        if (entry.reverse) reversal = entry.reason;
        else expense = entry;
        return ok({ id: 'x', repeated: false });
      }
      if (p.endsWith('/attribution/summary')) {
        const entry = {
          campaignId: 'camp',
          campaignName: 'Expo',
          currency: 'KWD',
          deals: 1,
          byCurrency: { KWD: '20.250' },
          returns:
            expense && !reversal
              ? [{ cost: '10.125', credited: '20.250', net: '10.125', currency: 'KWD', roiPercent: '100.00' }]
              : [],
          expenses: expense ? [{ ...expense, id: 'x', reversalReason: reversal }] : [],
          attributedDeals: [],
          members: 4,
          conversionRate: 25,
          averageDeal: 20.25,
        };
        return ok(
          url.searchParams.has('view')
            ? { rows: [entry], portfolio: { deals: 1, byCurrency: entry.byCurrency, excluded: 0 } }
            : entry,
        );
      }
      if (p.endsWith('/activities/t1/reschedule')) {
        rescheduled = { version: req.headers()['if-match'], target: req.postDataJSON().dueDate };
        task = { ...task, dueDate: rescheduled.target };
        return ok(task);
      }
      if (p.endsWith('/activities')) {
        if (req.method() === 'POST') {
          writes.push({ key: req.headers()['idempotency-key'], body: req.postDataJSON() });
          if (writes.length === 1)
            return route.fulfill({
              status: 503,
              json: { success: false, error: { message: 'Response lost' } },
            });
          task = { ...req.postDataJSON(), id: 't1', status: 'PLANNED', updatedAt: today, createdAt: today };
          return ok(task);
        }
        return ok(paged(task ? [task] : []));
      }
      return ok([]);
    });
    try {
      await page.goto(base + '/forecast', { waitUntil: 'domcontentloaded' });
      if (sales) {
        await page.getByRole('button', { name: /Inspect pipeline movement/ }).click();
        await page.getByText('Hardware renewal', { exact: true }).waitFor();
        await page.getByText('KWD −5.124', { exact: true }).waitFor();
        assert.equal(reads, 1);
        const review = page.getByRole('button', { name: 'Review follow-up' });
        if (writable) {
          await review.click();
          await page.getByRole('button', { name: /Create a task for tomorrow/ }).click();
          await page.getByRole('button', { name: 'Retry scheduling' }).click();
          await page.getByText('View scheduled follow-up').waitFor();
          assert.equal(writes.length, 2);
          assert.ok(writes[0].key);
          assert.deepEqual(writes[0], writes[1]);
          assert.equal(writes[0].body.dealId, 'd1');
          if (role === 'SALES_REP') {
            await page.getByText('View scheduled follow-up').click();
            await Promise.all([
              page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/activities/t1/reschedule')),
              page.getByRole('button', { name: '+60 min' }).click(),
            ]);
            assert.equal(rescheduled.version, '"' + today + '"');
            assert.equal(Date.parse(rescheduled.target) - Date.parse(writes[0].body.dueDate), 3600000);
            console.log('PASS task reschedule', role);
          }
        } else assert.equal(await review.count(), 0);
      } else {
        await page
          .getByText(/Ask your workspace administrator for deal access|Access denied|do not have access/i)
          .first()
          .waitFor();
        assert.equal(reads, 0);
      }
      if (role === 'SUPER_ADMIN' || role === 'MARKETING') {
        await page.goto(base + '/campaigns/attribution', { waitUntil: 'domcontentloaded' });
        await page.getByLabel('Attribution model').selectOption('linear');
        await page.locator('tr').filter({ hasText: 'Expo' }).getByRole('button').click();
        await page.locator('input[name=reference]').fill('INV-447');
        await page.locator('input[name=amount]').fill('10.125');
        await page.getByRole('button', { name: 'Record expense' }).click();
        await page.getByText('100.00%', { exact: true }).first().waitFor();
        assert.equal(expense.amount, '10.125');
        await page.getByRole('button', { name: 'Reverse expense' }).click();
        await page.locator('input[name=reason]').fill('Credit note');
        await page.getByRole('button', { name: 'Confirm reversal' }).click();
        await page.getByText('Expense reversed.').waitFor();
        assert.equal(reversal, 'Credit note');
        console.log('PASS expense', role);
      }
      if (role === 'SUPER_ADMIN' || role === 'SALES_MANAGER') {
        await page.goto(base + '/modules/claims', { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: 'Saved views' }).click();
        await page.getByText('Desk view').waitFor();
        if (role === 'SALES_MANAGER')
          assert.equal(await page.getByText('Replace with current columns').count(), 0);
        await page.getByRole('button', { name: 'Use view' }).click();
        await page.getByText('Last column value').first().waitFor();
        await page.reload();
        await page.getByText('Last column value').first().waitFor();
        console.log('PASS module', role);
      }
      if (role === 'SUPER_ADMIN') {
        // One settings change must cause one refresh across all observers.
        const before = navigationReads;
        const refreshed = page.waitForResponse(response => response.url().endsWith('/bff/auth/me/workspace-navigation'));
        await page.evaluate(() => window.dispatchEvent(new Event('nexus-navigation')));
        await refreshed;
        await page.waitForFunction(() => sessionStorage.getItem('nexus-workspace-terms-v1') !== null);
        await page.reload({waitUntil: 'domcontentloaded'});
        await page.getByRole('button', { name: 'Saved views' }).waitFor();
        assert.equal(navigationReads, before + 1, 'reload fetched duplicate workspace labels');
      }
      assert.deepEqual(errors, []);
      console.log('PASS', role, reads, writes.length);
    } catch (e) {
      console.log(
        'FAIL',
        role,
        e.message.slice(0, 160),
        errors,
        (await page.locator('body').innerText()).slice(-240),
      );
      process.exitCode = 1;
    } finally {
      await ctx.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
  await app.close();
  process.exit(process.exitCode || 0);
}
