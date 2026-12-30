// Disposable sales tenant only. Import a synthetic PDF without linking any existing buyer.
const { chromium, assert, check } = require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE, 'isolated-sales-fixture');
let stage = 'login';
(async () => {
  const browser = await chromium.launch();
  try {
    const p = await check(browser, 0, 'super_admin', 'en');
    p.setDefaultTimeout(35000);
    const name = 'Pilot PDF ' + Date.now();
    const fixture = await browser.newPage();
    await fixture.setContent('<h1>Quote {{quoteNumber}}</h1><p>Annual service</p><p>{{lineItems}}</p>');
    const buffer = await fixture.pdf();
    await fixture.close();
    stage = 'import document';
    await p.goto('/settings/quote-automation', { waitUntil: 'networkidle' });
    const upload = () => p.locator('#templates input[type=file]').setInputFiles({
      name: 'Offer.pdf', mimeType: 'application/pdf', buffer,
    });
    const review = p.getByRole('region', { name: 'Review PDF text' });
    const button = (label) => p.getByRole('button', { name: label, exact: true });
    const layout = p.locator('#templates fieldset');
    const initial = await layout.getByLabel('Section 1', { exact: true }).inputValue();
    await upload();
    await review.waitFor();
    stage = 'discard without overwriting';
    await button('Keep previous layout').click();
    assert.equal(await layout.getByLabel('Section 1', { exact: true }).inputValue(), initial);
    stage = 'edit and preview';
    await upload();
    const line = review.getByLabel('Section 2', { exact: true });
    assert.equal(await line.inputValue(), 'Annual service');
    await line.fill('Service plan {{currency}} {{total}}');
    await button('Preview').click();
    await review.getByText('Service plan USD 1,050', { exact: true }).waitFor();
    await review.getByText('Quote Q-1024', { exact: true }).waitFor();
    await review.getByText(/Support × 1/).waitFor();
    await button('Use PDF text').click();
    stage = 'save reviewed template';
    await p.getByPlaceholder('Enterprise quote pack').fill(name);
    const [saved] = await Promise.all([
      p.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/finance/quote-templates'),
      button('Validate & save template').click(),
    ]);
    assert(saved.ok() && (await saved.json()).success);
    stage = 'open persisted template';
    await p.reload();
    const row = p.getByText(name + ' v1', { exact: true }).locator('../..');
    await row.getByRole('button', { name: 'Edit as new version' }).click();
    assert.equal(await layout.getByLabel('Section 2', { exact: true }).inputValue(), 'Service plan {{currency}} {{total}}');
    await layout.getByText('Products and quantities').waitFor();
    stage = 'select in quote builder';
    await p.goto('/quotes/new');
    const select = p.getByLabel(/Quote template/).first();
    const deals = p.getByLabel('Select deal', { exact: true });
    await deals.locator('option').nth(1).waitFor({ state: 'attached' });
    const options = deals.locator('option');
    const count = await options.count();
    for (let i = 1; i < count; i++) {
      if (await options.nth(i).isDisabled()) continue;
      await deals.selectOption({ index: i });
      if (await select.count()) break;
    }
    const option = select.locator('option').filter({ hasText: name });
    const id = await option.getAttribute('value');
    assert(id);
    await select.selectOption(id);
    assert.equal(await select.inputValue(), id);
    console.log('PDF upload, discard, edit, preview, save, reopen and quote selection passed');
  } finally {
    await browser.close();
  }
})().catch((err) => {
  console.error('Pilot PDF failed at ' + stage, err.name, err.stack?.split('\n').filter(line => line.includes('pilot-pdf.cjs:')));
  process.exitCode = 1;
});
