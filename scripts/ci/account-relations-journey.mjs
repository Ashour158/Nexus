import assert from 'node:assert/strict';

// Signed-in disposable rep. Seed two child accounts, 51 Lease contracts, 51 Case
// tickets and one ticket named Restricted case in a different tenant.
export async function exerciseAccountRelations(page, base, accountId) {
  const url = base + '/accounts/' + encodeURIComponent(accountId);
  const select = label => page.getByText(label, { exact: true }).last().click();
  await page.goto(url);
  await select('Hierarchy');
  for (const name of ['Lower Egypt', 'Upper Egypt']) {
    await page.getByRole('link', { name }).first().waitFor();
  }
  for (const [label, path] of [['CPQ Quotes', 'quotes'], ['Orders', 'orders']]) {
    const read = page.waitForResponse(response => {
      const req = new URL(response.url());
      return req.pathname === '/bff/finance/' + path && req.searchParams.get('accountId') === accountId;
    });
    await select(label);
    assert.equal((await read).status(), 200);
  }
  await select('Contracts');
  await page.getByText('51 contracts', { exact: true }).waitFor();
  const leases = page.getByRole('link', { name: /^Lease / });
  assert.equal(await leases.count(), 51);
  await leases.last().click();
  await page.waitForURL('**/contracts?contractId=*');
  await page.getByText('View all contracts').waitFor();
  await page.getByText(/^Lease \d+$/).first().waitFor();

  await page.goto(url);
  await select('Support Tickets');
  await page.getByText('51 tickets', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: /^Case / }).count(), 51);
  assert.equal(await page.getByText('Restricted case').count(), 0);
  const deny = route => route.fulfill({ status: 403, json: { success: false, error: { message: 'Test denial' } } });
  const tickets = '**/bff/tickets/tickets?**';
  await page.route(tickets, deny);
  try {
    await page.reload();
    await select('Support Tickets');
    await page.getByText('Could not load tickets. Retry').waitFor();
    assert.equal(await page.getByRole('link', { name: /^Case / }).count(), 0);
  } finally {
    await page.unroute(tickets, deny);
  }
}
