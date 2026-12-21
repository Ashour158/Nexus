import assert from 'node:assert/strict';

// Local fault injection only. Use a disposable signed-in rep with a due task.
export async function exerciseMorningQueue(page, origin) {
  const tab = page;
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  let waiting = false;
  let failures = 0;
  try {
    await tab.route('**/api/email/connection', async route => {
      waiting = true;
      await stalled;
      await route.fulfill({ json: { connected: false } });
    });
    await tab.route('**/integrations/calendar/events**', async route => {
      failures++;
      await route.fulfill({ status: 503, json: { error: 'Test outage' } });
    });
    await tab.goto(origin + '/dashboard');
    await tab.getByRole('button', { name: 'My day', exact: true }).click();
    await tab.getByText('Could not load all items.', { exact: false }).first().waitFor();
    assert.ok(waiting && failures > 0, 'Mailbox stall and calendar outage must overlap');
    const action = tab.getByRole('button', { name: 'Mark done' });
    await action.waitFor();
    await action.click();
    await tab.getByRole('status').filter({ hasText: 'Completed ·' }).waitFor();
    release();
    await tab.getByText('Inbox disconnected.').waitFor();
  } finally {
    release();
    await tab.unroute('**/api/email/connection');
    await tab.unroute('**/integrations/calendar/events**');
  }
}
