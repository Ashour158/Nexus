import assert from 'node:assert/strict';

// Run with authenticated pages in two fresh, isolated test workspaces, in order.
export async function exerciseContactViews(page, base, create) {
  const name = 'Field desk QA';
  const open = async tab => {
    const response = tab.waitForResponse(r => r.url().includes('/saved-views') && r.request().method() === 'GET');
    await tab.goto(base + '/contacts');
    const result = await response;
    assert.equal(result.status(), 200);
    return result.json();
  };
  const views = await open(page);
  if (!create) {
    assert.ok(!JSON.stringify(views).includes(name), 'Team view leaked across workspaces');
    return;
  }
  const compact = tab => tab.getByRole('button', { name: 'Compact rows' });
  await compact(page).click();
  assert.equal(await compact(page).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: 'Views', exact: true }).click();
  await page.getByText('Save current view', { exact: true }).click();
  await page.getByPlaceholder('View name…').fill(name);
  await page.getByLabel('Share with team').check();
  const saved = page.waitForResponse(r => r.url().includes('/saved-views') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await saved).status(), 201);
  const tab = await page.context().newPage();
  try {
    await open(tab);
    await tab.getByRole('button', { name, exact: true }).first().click();
    assert.equal(await compact(tab).getAttribute('aria-pressed'), 'true');
  } finally {
    await tab.close();
  }
}
