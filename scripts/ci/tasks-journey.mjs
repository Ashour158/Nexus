import assert from 'node:assert/strict';

// Two disposable tenants. Seed 151 tasks in A with the oldest one named
// "Renewal at risk", and one unrelated task in B. Never use customer data.
export async function exerciseTasks(page, origin, accountName) {
  const target = new URL(origin);
  if (!['localhost', '127.0.0.1'].includes(target.hostname)) throw new Error('Local test workspaces only');
  const list = () => page.waitForResponse(r => r.request().method() === 'GET' &&
    new URL(r.url()).pathname.endsWith('/activities') && new URL(r.url()).searchParams.get('q') === 'Renewal at risk');
  await page.goto(origin + '/tasks', { waitUntil: 'domcontentloaded' });
  const search = page.getByPlaceholder('Search tasks...');
  await search.waitFor();
  if (accountName) await page.getByRole('row').filter({ hasText: 'Renewal at risk' }).waitFor();
  const matched = list();
  await search.fill('Renewal at risk');
  const response = await matched;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).data.total, accountName ? 1 : 0);
  const task = page.getByRole('row').filter({ hasText: 'Renewal at risk' });
  if (!accountName) {
    assert.equal(await task.count(), 0);
    return;
  }
  // An independent tab shares the HttpOnly cookie but starts with no
  // sessionStorage. It must fetch the rep's queue before showing an empty list.
  const second = await page.context().newPage();
  try {
    const restored = second.waitForResponse(r => new URL(r.url()).pathname === '/bff/auth/me/session-context');
    await second.goto(origin + '/tasks', { waitUntil: 'domcontentloaded' });
    assert.equal((await restored).status(), 200);
    await second.getByRole('row').filter({ hasText: 'Renewal at risk' }).waitFor();
  } finally {
    await second.close();
  }
  await page.getByRole('option', { name: 'Displayed (1)' }).waitFor({ state: 'attached' });
  let message;
  page.once('dialog', async dialog => { message = dialog.message(); await dialog.accept(); });
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const file = await download;
  assert.match(message, /Displayed rows .* 1 tasks /);
  const { readFile } = await import('node:fs/promises');
  const content = await readFile(await file.path(), 'utf8');
  assert.match(content, /Renewal at risk/);
  assert.doesNotMatch(content, /Prepare visit|Control task/);
  await file.delete();
  await page.getByLabel('Export format').selectOption('xlsx');
  page.once('dialog', async dialog => { message = dialog.message(); await dialog.accept(); });
  const excel = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const workbook = await excel;
  assert.match(message, /1 tasks .*XLSX/);
  assert.equal((await readFile(await workbook.path())).subarray(0, 2).toString(), 'PK');
  await workbook.delete();
  const done = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/complete'));
  await task.getByRole('button', { name: 'Complete', exact: true }).click();
  assert.equal((await done).status(), 200);
  await task.getByText('Completed', { exact: true }).first().waitFor();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await task.getByText('Completed', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: 'Add Task' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder('Call back the prospect').fill('Follow up with procurement');
  await dialog.locator('select').filter({ has: page.locator('option[value=accountId]') }).selectOption('accountId');
  await dialog.getByRole('combobox').filter({ hasNot: page.locator('option') }).first().fill(accountName);
  await dialog.getByText(accountName, { exact: true }).first().click();
  const create = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/activities'));
  await dialog.getByRole('button', { name: 'Create task' }).click();
  assert.equal((await create).status(), 201);
  await search.fill('Follow up with procurement');
  await page.getByRole('row').filter({ hasText: 'Follow up with procurement' }).waitFor();
}
