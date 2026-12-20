// Run on an isolated local tenant with two open USD deals ($1,000 and
// $5,000) in a 40% stage this quarter. Only the larger deal is edited.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

export async function signInAndExerciseForecast(origin, credentials, dealId) {
  const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await context.addCookies([{ url: origin, name: 'nexus_onboarding_seen', value: '1' }]);
    await context.addInitScript(() => localStorage.setItem('nexus_cookie_consent', 'rejected'));
    const page = await context.newPage();
    await page.goto(origin + '/login?redirect=/leads/new');
    await page.locator('input[type=email]').fill(credentials.email);
    await page.locator('input[type=password]').fill(credentials.password);
    await page.locator('button[type=submit]').click();
    await page.getByText('Create lead', { exact: true }).first().waitFor();
    await exerciseForecast(page, origin, dealId);
  } finally {
    await browser.close();
  }
}

export async function exerciseForecast(page, origin, dealId) {
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  assert.match(dealId, /^c[a-z0-9]+$/i);
  const visit = path => page.goto(origin + path, { waitUntil: 'domcontentloaded' });
  // Provisioning may include sample deals without an expected date.
  let startingUnscheduled;
  const checkForecast = async (count, pipeline, weighted, unscheduled = 0) => {
    const result = page.waitForResponse(r => new URL(r.url()).pathname === '/api/crm/forecast');
    await visit('/forecast');
    const response = await result;
    assert.equal(response.status(), 200, 'forecast request');
    const { data } = await response.json();
    assert.deepEqual([data.openDealCount, data.pipeline, data.weighted], [count, pipeline, weighted]);
    startingUnscheduled ??= data.unscheduled.openDealCount;
    assert.equal(data.unscheduled.openDealCount, startingUnscheduled + unscheduled);
    assert.equal(data.stages.length, 1);
    const stage = data.stages[0];
    assert.deepEqual([stage.dealCount, stage.totalAmount, stage.weightedAmount], [count, pipeline, weighted]);
    await page.getByText('Qualified', { exact: true }).first().waitFor();
    console.log('Matched forecast headline and stage', { count, pipeline, weighted, unscheduled });
  };
  const edit = async (category, day) => {
    await visit('/deals/' + dealId + '/edit');
    const field = page.getByLabel('Forecast category', { exact: true });
    await field.waitFor();
    await page.locator('input[value="Renewal 5000"]').waitFor();
    const date = page.getByLabel('Expected close date', { exact: true });
    const previous = await date.inputValue();
    if (category) await field.selectOption(category);
    if (day !== undefined) await date.fill(day);
    const saving = page.waitForResponse(r => r.request().method() === 'PATCH' &&
      new URL(r.url()).pathname.endsWith('/deals/' + dealId));
    await page.getByRole('button', { name: 'Save Changes' }).click();
    const response = await saving;
    assert.equal(response.status(), 200, 'update the deal');
    const { data } = await response.json();
    if (category) assert.equal(data.forecastCategory, category);
    if (day === '') assert.equal(data.expectedCloseDate, null);
    await page.waitForURL(origin + '/deals/' + dealId);
    return previous;
  };

  await checkForecast(2, 6000, 2400);
  const originalDate = await edit('OMITTED');
  assert.ok(originalDate);
  await checkForecast(1, 1000, 400);
  await edit('PIPELINE');
  await checkForecast(2, 6000, 2400);
  await edit(undefined, '');
  await checkForecast(1, 1000, 400, 1);
  await edit(undefined, originalDate);
  await checkForecast(2, 6000, 2400);
}
