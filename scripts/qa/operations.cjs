// Run only after provisioning a fresh, isolated staging tenant. Never send or launch.
const assert = require('node:assert/strict');

module.exports = async function operations({ actors, base, id }) {
  assert.match(base, /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/);
  const marketing = actors.MARKETING.p;
  const support = actors.CUSTOMER_SUCCESS.p;
  const button = (p, name) => p.getByRole('button', { name, exact: true }).first();
  const name = 'Pilot campaign ' + id;
  await marketing.goto(base + '/campaigns/new');
  await marketing.locator('#name').fill(name);
  await button(marketing, 'Create campaign').click();
  await button(marketing, 'Edit draft').waitFor();
  await marketing.reload();
  await button(marketing, 'Edit draft').click();
  await marketing.getByLabel('Subject', { exact: true }).fill('Pilot preview');
  await marketing.getByLabel('Message body', { exact: true }).fill('<p>Draft for review</p>');
  await marketing.frameLocator('iframe[title="Draft preview"]').getByText('Draft for review').waitFor();
  await button(marketing, 'Save draft').click();
  await button(marketing, 'Edit draft').waitFor();
  await marketing.reload();
  await marketing.getByText('Draft for review', { exact: true }).first().waitFor();
  await marketing.getByText(/Before sending, add audience/).waitFor();
  await marketing.goto(base + '/campaigns/journeys');
  await marketing.getByRole('combobox', { name: 'Campaign', exact: true }).getByRole('option', { name }).waitFor({ state: 'attached' });
  await marketing.getByLabel('Active workflow journey').waitFor();
  await marketing.getByLabel('Audience segment').waitFor();
  assert(await button(marketing, 'Create journey').isDisabled());
  console.log('Verified editable campaign, preview, reload and incomplete launch guard');

  await support.goto(base + '/tickets');
  await button(support, 'New ticket').click();
  await support.locator('#ticket-subject').fill('Pilot issue ' + id);
  await button(support, 'Create ticket').click();
  await support.getByText('No policy applied', { exact: true }).waitFor();
  await support.locator('#status-select').selectOption('RESOLVED');
  await support.getByLabel('Resolution note').fill('Unable to complete before reply');
  await support.getByText('Assign a resolver first.').waitFor();
  await support.getByText(/Save a public reply before marking/).waitFor();
  assert(await button(support, 'Resolve ticket').isDisabled());
  await button(support, 'Cancel').click();
  await support.reload();
  await support.locator('#status-select option[value="RESOLVED"]').waitFor({ state: 'attached' });
  console.log('Verified no SLA coverage and blocked unanswered resolution');
};
