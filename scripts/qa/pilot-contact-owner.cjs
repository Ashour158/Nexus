// Disposable sales pilot only. Transfer the first fixture contact and restore it.
const { chromium, assert, check } = require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE, 'isolated-sales-fixture');
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await check(browser, 0, 'super_admin', 'en');
    await page.goto('/contacts');
    const label = await page.locator('button[aria-label^="View details for"]').first().getAttribute('aria-label');
    async function editor() {
      await page.getByRole('button', { name: label, exact: true }).first().click();
      await page.getByRole('button', { name: 'Edit', exact: true }).last().click();
      await page.locator('#contact-form-heading').waitFor();
      return page.locator('label').filter({ hasText: /^Owner/ }).locator('select').last();
    }
    let select = await editor();
    await select.locator('option').filter({ hasText: /SALES_REP |SALES_MANAGER / }).first().waitFor({ state: 'attached' });
    const old = await select.inputValue();
    const next = await select.locator('option').evaluateAll((options, oldId) =>
      options.find(option => option.value !== oldId && /SALES_REP |SALES_MANAGER /.test(option.textContent))?.value, old);
    assert(old && next);
    for (const value of [next, old]) {
      await select.selectOption(value);
      const [response] = await Promise.all([
        page.waitForResponse(r => /PUT|PATCH/.test(r.request().method()) && r.url().includes('/contacts/')),
        page.getByRole('button', { name: 'Save', exact: true }).last().click(),
      ]);
      assert.equal(response.status(), 200);
      await page.reload();
      select = await editor();
      await select.locator('option').filter({ hasText: /SALES_REP |SALES_MANAGER / }).first().waitFor({ state: 'attached' });
      assert.equal(await select.inputValue(), value);
      console.log(value === old ? 'Original owner restored' : 'Reassignment persisted');
    }
  } finally {
    await browser.close();
  }
})().catch(() => { console.error('Contact transfer or restoration failed'); process.exitCode = 1; });
