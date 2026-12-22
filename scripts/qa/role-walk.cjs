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
    const button = (n) => p.getByRole('button', { name: n, exact: true }).first();
    const save = async (part, click, method = 'POST') => {
      let [r] = await Promise.all([
        p.waitForResponse((r) => r.request().method() === method && new URL(r.url()).pathname.endsWith(part)),
        click.click(),
      ]);
      console.log(step, method, part, r.status());
      assert(r.ok());
      token = (await r.json()).data.accessToken;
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
        let i = 0;
        for (const v of ['Workspace QA ' + id, 'Sales', 'Tester'])
          await p.locator('form input[type=text]').nth(i++).fill(v);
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

    const api = async (path, data, auth = token) => {
      const r = await p.request.fetch(base + '/bff/auth' + path, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + auth, Origin: base },
        data,
      });
      assert(r.ok(), path + ' ' + r.status());
      return (await r.json()).data;
    };
    const roles = (await api('/roles?limit=100')).data;
    console.log(roles.map((r) => r.name));
    const views = {
      SUPER_ADMIN: 'Company operations',
      ADMIN: 'Workspace administration',
      SALES_MANAGER: 'Sales management',
      SALES_REP: 'Personal sales',
      FINANCE: 'Finance',
      CUSTOMER_SUCCESS: 'Customer success',
      MARKETING: 'Marketing',
      READ_ONLY: 'Business overview',
    };
    const actors = { SUPER_ADMIN: { p, token } };
    for (const [role, title] of Object.entries(views)) {
      step = role;
      if (role !== 'SUPER_ADMIN') {
        const email = role.toLowerCase() + id + '@example.test';
        const user = await api('/users/invite', {
          email,
          firstName: 'Pilot',
          lastName: 'Tester',
          roleIds: [roles.find((r) => r.name === role).id],
          sendEmail: false,
        });
        assert(user.temporaryPassword);
        p = await b.newPage();
        p.setDefaultTimeout(45000);
        await p.goto(base + '/login');
        await p.locator('form input[type=email]').fill(email);
        await p.locator('form input[type=password]').fill(user.temporaryPassword);
        const [r] = await Promise.all([
          p.waitForResponse((r) => r.url().endsWith('/auth/login') && r.request().method() === 'POST'),
          p.locator('form button[type=submit]').click(),
        ]);
        assert(r.ok(), 'Login ' + r.status());
        const first = (await r.json()).data;
        assert.equal(first.mustChangePassword, true);
        const denied = await p.request.get(base + '/bff/auth/me/directory', {
          headers: { Authorization: 'Bearer ' + first.accessToken },
        });
        assert.equal(denied.status(), 403);
        const updated = 'Ab3!' + require('crypto').randomBytes(18).toString('hex');
        await p.getByLabel('New password').fill(updated);
        await p.getByLabel('Confirm password').fill(updated);
        await button('Change password').click();
        await p.locator('form input[type=email]').fill(email);
        await p.locator('form input[type=password]').fill(updated);
        const [login] = await Promise.all([
          p.waitForResponse((r) => r.url().endsWith('/auth/login') && r.request().method() === 'POST'),
          p.locator('form button[type=submit]').click(),
        ]);
        assert(login.ok(), 'Sign in after password change ' + login.status());
        const jwt = (await login.json()).data.accessToken;
        actors[role] = { p, token: jwt };
        assert.deepEqual(JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url')).roles, [role]);
        await p.waitForURL((u) => !u.pathname.includes('login'));
        await button('Reject non-essential')
          .click({ timeout: 1200 })
          .catch(() => {});
      }
      await go('/dashboard');
      step = role;
      console.log(role, await p.locator('main h1').first().innerText());
      await p.getByRole('heading', { name: title, exact: true }).first().waitFor();
      const nav = p.getByRole('navigation', { name: 'Workspace actions' });
      const destination = {
        SUPER_ADMIN: '/settings/company',
        ADMIN: '/settings/users',
        SALES_MANAGER: '/pipeline',
        SALES_REP: '/leads',
        FINANCE: '/invoices',
        CUSTOMER_SUCCESS: '/tickets',
        MARKETING: '/campaigns',
        READ_ONLY: '/accounts',
      }[role];
      const link = nav.locator('a[href="' + destination + '"]');
      await link.click();
      await p.waitForURL(base + destination);
      await p.locator('main h1,main h2').first().waitFor();
      await p.waitForTimeout(900);
      assert.doesNotMatch(
        await p.locator('main').first().innerText(),
        /application error|failed to load|could not load|not authorized|access denied|something went wrong|not found/i,
      );
      console.log('Verified', role, destination);
      await go('/notifications');
      await p.locator('main h1,main h2').first().waitFor();
    }
    step = 'First sale';
    await require('./first-sale.cjs')({ actors, b, base, id });
    console.log('PASS');
  } catch (e) {
    console.log('failure', step, e.name, e.message.split('\n')[0].slice(0, 95));
    process.exitCode = 1;
  } finally {
    await b.close();
  }
})();
