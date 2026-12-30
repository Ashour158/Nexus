// Disposable English sales fixture only. Both coordinates are synthetic.
const { chromium, check, assert } = require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE, 'isolated-sales-fixture');

async function run() {
  const browser = await chromium.launch();
  try {
    const page = await check(browser, 0, 'sales_rep', 'en');
    const context = page.context();
    await context.grantPermissions(['geolocation'], { origin: 'http://127.0.0.1:57500' });
    await context.setGeolocation({ latitude: 30.04, longitude: 31.24, accuracy: 12 });
    const response = await page.goto('/activities', { waitUntil: 'networkidle' });
    assert.match(response.headers()['permissions-policy'], /geolocation=\(self\)/);
    const button = (root, name) => root.getByRole('button', { name, exact: true }).first();
    const dialog = page.getByRole('dialog');
    const subject = 'Pilot appointment ' + Date.now();
    const time = minutes => new Date(Date.now() + minutes * 60000).toISOString().slice(0,16);
    async function submit(action) {
      const [res] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname.includes('/activities') &&
          ['POST','PATCH','PUT'].includes(r.request().method())),
        action.click(),
      ]);
      assert(res.ok(), 'Activity request failed with HTTP ' + res.status());
      return (await res.json()).data;
    }
    async function locate(root, expected) {
      await button(root, 'Use my current location').click();
      await page.waitForFunction(text => document.querySelector('input[placeholder="Enter a site or address"]')
        ?.value.includes(text), expected);
    }

    await button(page, 'New activity').click();
    await dialog.locator('select').first().selectOption('VISIT');
    await dialog.getByPlaceholder('Follow up with client').fill(subject);
    await dialog.getByLabel('Start date and time').fill(time(-5));
    await dialog.getByLabel('End date and time').fill(time(30));
    await dialog.getByLabel('Location', { exact: true }).fill('Acceptance office');
    await dialog.getByPlaceholder('Attendees').fill('buyer1@example.test, buyer2@example.test');
    await dialog.locator('[role=combobox]').filter({ hasNot: page.locator('option') }).last().click();
    await page.locator('[role=listbox]:visible [role=option]').first().click();
    const created = await submit(button(dialog,'Create activity'));
    assert.equal(created.attendees.length, 2);
    assert.equal(created.duration, 35);
    await page.reload({ waitUntil: 'networkidle' });
    const card = page.getByText(subject, {exact: true}).first().locator('../../..');
    await button(card, 'Check in').click();
    await locate(card, '30.04000');
    const arrival = await submit(button(page,'Confirm check-in'));
    assert.equal(arrival.status, 'IN_PROGRESS');
    await page.reload({ waitUntil: 'networkidle' });

    await button(card,'Complete').click();
    await dialog.locator('select').first().selectOption('FULFILLED');
    await dialog.getByLabel('Result brief').fill('Buyer confirmed installation window.');
    await context.setGeolocation({ latitude: 30.05, longitude: 31.25, accuracy: 10 });
    await locate(dialog, '30.05000');
    const completed = await submit(button(dialog,'Complete'));
    assert.equal(completed.status, 'COMPLETED');
    await page.reload({ waitUntil: 'networkidle' });
    await card.getByText('Work delivered').waitFor();
    console.log('PASS scheduled visit, two attendees, check-in, check-out and completed result');
  } finally {
    await browser.close();
  }
}

run().catch(error => {
  console.error(error.name, error.stack.split('\n').filter(line => line.includes('pilot-visit.cjs:')));
  process.exitCode = 1;
});
