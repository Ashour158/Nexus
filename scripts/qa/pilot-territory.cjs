// Isolated tenant only. Seed an active "Pilot East" territory with region and postal rules first.
const { chromium, assert, check } = require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE, 'isolated-sales-fixture');
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await check(browser, 0, 'super_admin', 'en');
    await page.goto('/leads/new', { waitUntil: 'networkidle' });
    await page.getByLabel(/Customer type/).selectOption('INDIVIDUAL');
    const suffix = Date.now();
    await page.getByLabel(/^First name/).fill('Routing');
    await page.getByLabel(/^Last name/).fill('Acceptance' + suffix);
    await page.getByLabel(/^Email/).first().fill('routing' + suffix + '@example.test');
    await page.getByLabel(/^Country/).fill('EG');
    await page.getByLabel(/^State or governorate/).fill('East');
    await page.getByLabel(/^Postal code/).fill('12345');
    const [res] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/leads')),
      page.locator('form button[type=submit]').click(),
    ]);
    assert.equal(res.status(), 201);
    const payload = res.request().postDataJSON();
    assert.equal(payload.customFields.routingRegion, 'East');
    assert.equal(payload.customFields.routingPostalCode, '12345');
    const { data } = await res.json();
    assert(data.id);
    await page.waitForURL(url => url.pathname.endsWith('/leads/' + data.id));
    const [persisted] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' &&
        new URL(r.url()).pathname.endsWith('/leads/' + data.id) &&
        ['xhr', 'fetch'].includes(r.request().resourceType())),
      page.reload(),
    ]);
    assert.equal(persisted.status(), 200);
    const lead = (await persisted.json()).data;
    assert.equal(lead.id, data.id);
    assert.equal(lead.territoryId, 'pilot-east-42');
    console.log('PASS lead form, create and territory readback');
  } finally {
    await browser.close();
  }
})().catch(err => {
  console.error(err.name, err.stack?.split('\n').filter(line => line.includes('.cjs:')));
  process.exitCode = 1;
});
