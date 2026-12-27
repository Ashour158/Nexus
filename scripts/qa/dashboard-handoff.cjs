'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {execFileSync} = require('node:child_process');
// Read the downloaded workbook using the exact parser shipped with reporting.
// Only the isolated GitHub runner may execute the container command.
module.exports = async ({ actors, base, req, uid, id }) => {
  assert.equal(base, 'http://localhost:3100');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.DRILL_RUNNER, 'github-hosted');
  assert.match(String(id), /^\d+$/);
  const admin = actors.SUPER_ADMIN, peer = actors.ADMIN, reader = actors.READ_ONLY;
  const p = admin.p;
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const visit = (page, url) => page.goto(base + url, { waitUntil: 'domcontentloaded', timeout: 75000 });
  const refresh = page => page.reload({ waitUntil: 'domcontentloaded', timeout: 75000 });
  const failures = [];
  async function probe(label, run) {
    try {
      await run();
      console.log('PASS', label);
    } catch (e) {
      process.exitCode = 1;
      failures.push(label);
      console.log('FAIL', label, e.name, e.stack?.match(/dashboard-handoff\.cjs:\d+/)?.[0],
        e.message.match(/^[a-z-]+ \d+ [A-Z_]+$/)?.[0] ?? '');
    }
  }
  async function call(actor, route, method, status, data) {
    const cookies = await actor.p.context().cookies(base);
    const response = await actor.p.request.fetch(base + '/bff/' + route, {
      method, data, maxRedirects: 0,
      headers: { Origin: base, Authorization: 'Bearer ' + actor.token,
        'x-csrf-token': cookies.find(c => c.name === 'csrf_token_client')?.value || '' },
    });
    assert.equal(response.status(), status, method + ' status ' + response.status());
    const json = await response.json();
    if (status >= 400) assert.equal(json.success, false);
    return json;
  }
  async function action(page, route, method, status, run) {
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/' + route) && r.request().method() === method),
      run(),
    ]);
    assert.equal(response.status(), status);
    return response.json();
  }
  await probe('449 dashboard create, filter, resize, restore, share, schedule and export', async () => {
    const name = 'Dashboard QA ' + id;
    await visit(p, '/analytics/dashboards');
    await button(p, 'New dashboard').first().click();
    await p.getByPlaceholder('e.g. Q3 Sales Review').fill(name);
    const created = await action(p, 'bi/dashboards', 'POST', 201, () => button(p, 'Create').click());
    assert.equal(created.data.ownerId, uid(admin));
    assert.equal(created.data.isShared, false);
    const dashboardId = created.data.id;
    const route = 'bi/dashboards/' + dashboardId;
    const url = '/analytics/dashboards/' + dashboardId;
    await p.locator('a[href="' + url + '"]').click();
    await p.getByRole('heading', { name, exact: true }).waitFor();
    await call(peer, route, 'GET', 404);
    await button(p, 'Add widget').first().click();
    const editor = p.locator('div').filter({ has: p.getByPlaceholder('e.g. Deals by stage') })
      .filter({ has: p.locator('footer') }).last();
    await editor.getByPlaceholder('e.g. Deals by stage').fill('QA deals');
    await editor.getByLabel('Chart type').selectOption('kpi');
    const section = label => editor.getByText(label, { exact: true }).locator('xpath=../..');
    const measures = section('Measures');
    await button(measures, 'Add').click();
    await measures.locator('select').nth(1).selectOption('deal_id');
    const filters = section('Filters');
    await button(filters, 'Add').click();
    await filters.locator('select').nth(0).selectOption('owner_id');
    await filters.locator('select').nth(1).selectOption('in');
    await filters.locator('input').fill([uid(admin), uid(actors.SALES_REP)].join(', '));
    const save = editor.locator('footer').getByRole('button', { name: 'Add widget' });
    const deal = (await action(p, route + '/widgets', 'POST', 201, () => save.click())).data;
    assert.deepEqual(deal.spec.filters, [{ field: 'owner_id', op: 'in', value: [uid(admin), uid(actors.SALES_REP)] }]);
    await p.getByRole('heading', { name: 'QA deals' }).waitFor();
    const lead = await req(admin, route + '/widgets', {
      title: 'QA leads', sortOrder: 1, chartType: 'table',
      spec: { dataset: 'leads', perRecord: true, dimensions: [],
        filters: [{ field: 'source', op: 'eq', value: 'MANUAL' }],
        measures: [{ field: 'lead_id', agg: 'count', alias: 'n' }, { formula: 'n * 2', alias: 'doubled' }] },
    });
    await refresh(p);
    await p.getByRole('heading', { name: 'QA leads' }).waitFor();
    const resized = await action(p, route + '/widgets/' + deal.id, 'PATCH', 200,
      () => button(p, 'Full width').first().click());
    assert.equal(resized.data.position.w, 12);
    await button(p, 'Half width').waitFor();
    await call(admin, route + '/widgets/' + deal.id, 'PATCH', 409, { updatedAt: deal.updatedAt, position: { w: 6 } });
    await action(p, route + '/widgets/reorder', 'PUT', 200, () => button(p, 'Move right').first().click());
    await refresh(p);
    const first = p.locator('h3').filter({ hasText: /^QA (leads|deals)$/ }).first();
    await first.waitFor();
    assert.equal(await first.innerText(), 'QA leads');
    await button(p, 'Half width').waitFor();
    const stored = await req(admin, route);
    assert.deepEqual(stored.widgets.map(w => w.id), [lead.id, deal.id]);
    assert.equal(stored.widgets[1].position.w, 12);
    await action(p, route, 'PATCH', 200, () => button(p, 'Share with workspace').click());
    try {
      await button(p, 'Make private').waitFor();
      await visit(peer.p, url);
      await peer.p.getByRole('heading', { name: 'QA deals' }).waitFor();
      assert.equal(await button(peer.p, 'Edit').count(), 0);
      assert.equal(await button(peer.p, 'Add widget').count(), 0);
      await call(peer, route, 'PATCH', 404, { isShared: false });
      await call(peer, route + '/widgets/' + deal.id, 'PATCH', 404, { position: { w: 6 } });
      await call(reader, route, 'GET', 403);
      await call(reader, route + '/export', 'GET', 403);
      const schedule = p.getByLabel('Scheduled checks');
      const scheduled = await action(p, route, 'PATCH', 200, () => schedule.selectOption('0 8 * * 1'));
      assert(Date.parse(scheduled.data.nextRunAt) > Date.now());
      await refresh(p);
      await schedule.waitFor();
      assert.equal(await schedule.inputValue(), '0 8 * * 1');
      const shared = await req(peer, route);
      assert(!('scheduleEmail' in shared || 'scheduleCron' in shared));
      const stopped = await action(p, route, 'PATCH', 200, () => schedule.selectOption(''));
      assert.equal(stopped.data.nextRunAt, null);
      const expected = [];
      for (const widget of stored.widgets) {
        const result = await req(admin, 'analytics/query', widget.spec);
        assert.equal(result.rows.length, 1);
        expected.push(result.columns.map(c => Number(result.rows[0][c.key])));
      }
      assert.equal(expected[0][1], 2 * expected[0][0]);
      const [download] = await Promise.all([
        p.waitForEvent('download'), button(p, 'Export current data (.xlsx)').click(),
      ]);
      assert.equal(await download.failure(), null);
      assert.match(download.suggestedFilename(), /\.xlsx$/);
      const sheets = JSON.parse(execFileSync('docker', ['exec', '-i', 'nexus-reporting', 'node', '--input-type=commonjs', '-e', `
        const XLSX = require('xlsx');
        const book = XLSX.read(require('node:fs').readFileSync(0), { type: 'buffer' });
        process.stdout.write(JSON.stringify(book.SheetNames.map(name => ({
          name, rows: XLSX.utils.sheet_to_json(book.Sheets[name], {header: 1})
        }))));
      `], {input:await fs.readFile(await download.path()), encoding:'utf8'}));
      assert.deepEqual(sheets.map(s => s.name), ['1 QA leads', '2 QA deals']);
      for (const [i, sheet] of sheets.entries()) {
        assert.equal(sheet.rows.length, 2);
        assert.deepEqual(sheet.rows[1], expected[i]);
      }
      await download.delete();
    } finally {
      // Never leave this probe's dashboard shared or scheduled, including on download failure.
      await call(admin, route, 'PATCH', 200, { isShared: false, scheduleCron: null });
    }
    await call(peer, route, 'GET', 404);
    await call(peer, route + '/export', 'GET', 404);
    await refresh(peer.p);
    await peer.p.getByText(/Dashboard not available/).waitFor();
    assert.equal(await peer.p.getByRole('heading', { name: 'QA deals' }).count(), 0);
  });

  if (failures.length) throw Error('Dashboard verification failed');
};
