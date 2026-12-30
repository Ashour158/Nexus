const { chromium } = require(require.resolve('playwright', { paths: ['./apps/web'] }));
const assert = require('node:assert/strict');
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  let token;
  let step = 'start',
    p;
  try {
    const base = process.env.PILOT_URL;
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const id = Date.now(),
      email = 'qa' + id + '@example.test',
      pw = 'Aa9!' + require('crypto').randomBytes(15).toString('hex');
    const go = async (path) => {
      step = path;
      await p.goto(base + path);
      await p.locator('main h1, main h2').first().waitFor();
    };
    const label = (n) => p.getByLabel(n).first(),
      button = (n) => p.getByRole('button', { name: n, exact: true }).first();
    const save = async (part, click, method = 'POST') => {
      let [r] = await Promise.all([
        p.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname.endsWith(part)),
        click.click(),
      ]);
      console.log(step, method, part, r.status());
      assert(r.ok());
      if (part === '/auth/login') token = (await r.json()).data.accessToken;
    };
    for (const act of ['register', 'login']) {
      p = await b.newPage();
      p.setDefaultTimeout(45000);
      step = act;
      p.on('response', (r) => {
        const path = new URL(r.url()).pathname;
        if (r.status() >= 400 && !path.startsWith('/_next'))
          console.log('HTTP', r.status(), path.replace(/[a-z0-9-]{20,}/gi, '[id]').slice(0, 65));
      });
      await p.goto(base + '/' + act);
      if (act === 'register') {
        await p.locator('form input[autocomplete="organization"]').fill('Workspace QA ' + id);
        await p.locator('form input[autocomplete="given-name"]').fill('Sales');
        await p.locator('form input[autocomplete="family-name"]').fill('Tester');
      }
      await p.locator('form input[type=email]').fill(email);
      for (const el of await p.locator('form input[type=password]').all()) await el.fill(pw);
      await save('/auth/' + act, p.locator('form button[type=submit]'));
      await p.waitForURL((u) => !u.pathname.includes(act));
      if (act === 'register') await p.close();
    }
    await button('Reject non-essential')
      .click({ timeout: 3500 })
      .catch(() => {});
    await go('/settings/company');
    await p.locator('input[required]').first().fill('QA Workspace');
    await save('/company', button('Save changes'), 'PUT');
    await p.reload();
    await p.locator('input[required]').first().waitFor();
    assert.equal(await p.locator('input[required]').first().inputValue(), 'QA Workspace');
    const api = async (path, data) => {
      const res = await p.request.fetch(base + path, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, Origin: base },
        data,
      });
      assert(res.ok(), path + ' HTTP ' + res.status());
      return (await res.json()).data;
    };
    await api('/bff/finance/currencies', {
      code: 'USD',
      name: 'US Dollar',
      symbol: '$',
      isBase: true,
      initialBaseOnly: true,
    });
    const actor = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub;
    const pipelines = await api('/bff/crm/pipelines');
    const pipeline = pipelines[0];
    assert(pipeline, 'No starter pipeline');
    const stages = pipeline.stages ?? (await api('/bff/crm/pipelines/' + pipeline.id + '/stages'));
    const lead = await api('/bff/crm/leads', {
      firstName: 'Test', gdprConsent: true,
      lastName: 'Buyer',
      company: 'Pilot Buyer',
      ownerId: actor,
      email: 'buyer' + id + '@example.test',
      assignmentMode: 'manual',
    });
    const converted = await api('/bff/crm/leads/' + lead.id + '/convert', {
      createDeal: true,
      accountName: 'Pilot Buyer',
      dealName: 'Pilot opportunity',
      dealAmount: 1000,
      pipelineId: pipeline.id,
      stageId: stages[0].id,
      expectedCloseDate: new Date(Date.now() + 14 * 86400000).toISOString(),
    });
    assert(converted.deal?.id && converted.contact?.id);
    console.log('Verified clean workspace lead conversion');
    await go('/accounts/new');
    await label('Individual').check();
    await label('Full name').fill('QA Individual');
    await label('Currency').selectOption('USD');
    await save('/accounts', button('Save account'));
    await p.waitForURL(/accounts\/(?!new)[a-z0-9]+$/);
    await button('Edit Account').click();
    await p.locator('input[name=name]').first().fill('QA Individual Updated');
    await save(new URL(p.url()).pathname, button('Save Changes'), 'PATCH');
    await p.reload();
    await p.getByText('QA Individual Updated', { exact: true }).first().waitFor();
    await go('/products/new');
    for (let [name, v] of Object.entries({
      name: 'Test Product 422',
      sku: 'QA422',
      listPrice: '100',
      cost: '55',
    }))
      await p.locator('input[name=' + name + ']').fill(v);
    await save('/products', button('Create product'));
    await go('/settings/quote-automation');
    const word = require('../../apps/web/src/lib/server/quote-document-preview.ts').buildPreviewDocxBuffer({
      name: 'Pilot buyer',
      quoteNumber: '{{quoteNumber}}',
    });
    await p.locator('input[type=file]').first().setInputFiles({
      name: 'Pilot.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: word,
    });
    await p.getByText(/Imported for review/).waitFor();
    await p.getByPlaceholder('Enterprise quote pack').fill('Pilot Word design');
    await button('Preview').click();
    await button('Edit layout').click();
    await save('/quote-templates', button('Validate & save template'));
    await p.reload();
    await p
      .getByText(/Pilot Word design/)
      .first()
      .waitFor();
    await go('/quotes/new');
    for (const field of ['Select deal', 'Buyer receiving this quote']) {
      let sel = label(field);
      await sel.locator('option').nth(1).waitFor({ state: 'attached' });
      await sel.selectOption({ index: 1 });
    }
    await button('Next step').click();
    await p
      .getByRole('button', { name: /Test Product 422/ })
      .first()
      .click();
    await p.getByRole('button', { name: 'Remove', exact: true }).first().waitFor();
    await button('Next step').click();
    await button('Run CPQ & continue').click();
    await label('Quote name').fill('QA draft');
    await label('Terms and conditions').fill('QA delivery terms 422');
    await save('/quotes', button('Create quote'));
    await p.waitForURL(/quotes\/(?!new)[a-z0-9]+$/);
    await p.reload();
    await p.getByText('QA delivery terms 422', { exact: false }).first().waitFor();
    console.log('Verified reloaded quote terms');
    const ref = base + '/bff/metadata/coding-rules/register/records';
    const headers = { Authorization: 'Bearer ' + token, Origin: base };
    const list = async (type, archived = false) => {
      const r = await p.request.get(ref + '?entityType=' + type + '&archived=' + archived + '&page=1', {
        headers,
      });
      assert(r.ok(), type + ' ' + r.status());
      return (await r.json()).data.rows;
    };
    for (const type of ['ACCOUNT', 'PRODUCT', 'QUOTE']) {
      step = 'register ' + type;
      const [item] = await list(type);
      assert(item?.code, 'Missing ' + type);
      for (const archive of [true, false]) {
        const r = await p.request.patch(ref + '/' + item.id, { headers, data: { archive } });
        assert(r.ok(), type + ' ' + r.status());
        assert((await list(type, archive)).some((x) => x.id === item.id));
      }
      console.log(type, 'filed, archived and restored');
    }
    for (const path of [
      '/dashboard',
      '/analytics',
      '/analytics/reports/builder',
      '/analytics/dashboards',
      '/campaigns/segments',
      '/campaigns/journeys',
      '/campaigns/attribution',
      '/notifications',
      '/settings/company/pipelines',
      '/settings/tenants',
      '/settings/coding-rules',
      '/settings/tax',
      '/command-center',
      '/reports',
    ]) {
      await go(path);
      await p.waitForTimeout(600);
      const body = await p.locator('body').innerText();
      if (
        /something went wrong|application error|\[object Object\]|failed to load|could not load|not authorized/i.test(
          body,
        )
      )
        throw Error('page error');
      console.log('opened', path);
    }
    console.log('PASS');
  } catch (e) {
    console.log('failure', step, e.name, e.message.split('\n')[0].slice(0, 95));
    process.exitCode = 1;
  } finally {
    await b.close();
  }
})();
