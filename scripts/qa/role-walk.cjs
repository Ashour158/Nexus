const { chromium } = require(require.resolve('playwright', { paths: ['./apps/web'] }));
const assert = require('node:assert/strict');
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  // The extended probes need a disposable tenant entitled to custom modules.
  // PILOT_URL=http://127.0.0.1:<port> NEXUS_EXTENDED_QA=1 node scripts/qa/role-walk.cjs
  const extended = process.env.NEXUS_EXTENDED_QA === '1';
  let token;
  let step = 'start',
    p;
  try {
    const base = process.env.PILOT_URL;
    assert.match(base, /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/);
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

    const adminPage = p;
    if (extended && process.env.NEXUS_DRILL_FIXTURES === '1') {
      // Only the ephemeral runner can provision the newly registered test
      // workspace. Leave existing subscriptions and every other user alone.
      assert.equal(process.env.GITHUB_ACTIONS, 'true');
      assert.equal(process.env.DRILL_RUNNER, 'github-hosted');
      assert.equal(base, 'http://localhost:3100');
      assert.match(email, /^qa\d+@example\.test$/);
      const { execFileSync } = require('node:child_process');
      const result = execFileSync('docker', [
        'exec', '-i', 'nexus-postgres', 'psql', '-XAtq', '-U', 'nexus',
        '-d', 'nexus_auth', '-v', 'ON_ERROR_STOP=1', '-v', 'email=' + email,
      ], { encoding: 'utf8', input: `
        INSERT INTO "TenantEntitlement" (id, "tenantId", plan, enabled, limits, "updatedAt")
        SELECT 'drill-' || u."tenantId", u."tenantId", 'Disposable', true,
          (SELECT jsonb_object_agg(metric, jsonb_build_object('mode','hard','limit',500))
           FROM unnest(ARRAY['custom_modules','sandboxes','rollup_fields','legal_entities',
                            'workflow_runs','e_invoices','ai_agent_runs']) AS metric), now()
        FROM "User" u WHERE u.email = :'email' AND u."createdAt" > now() - interval '5 minutes'
        RETURNING 1;` });
      assert.equal(result.trim(), '1');
    }
    const api = async (path, data, auth = token) => {
      const csrf = (await adminPage.context().cookies(base)).find(c => c.name === 'csrf_token_client');
      const r = await adminPage.request.fetch(base + '/bff/auth' + path, {
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + auth, Origin: base, 'x-csrf-token': csrf?.value ?? '' },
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
    const destinations = {};
    const deniedNotifications = [];
    const actors = { SUPER_ADMIN: { p, token } };
    for (const [role, title] of Object.entries(views)) {
      step = role;
      if (role !== 'SUPER_ADMIN') {
        // Invitations use two sign-ins per role. Keep the same-IP synthetic
        // clients inside the real login limit without disabling throttling.
        if (role === 'FINANCE') await p.waitForTimeout(61_000);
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
      p.on('response', response => {
        if (response.status() === 403 && new URL(response.url()).pathname.includes('/notifications')) {
          deniedNotifications.push(role);
        }
      });
      await go('/dashboard');
      step = role;
      console.log('Checking role dashboard', role);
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
      destinations[role] = destination;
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
    if (extended) {
      step = 'Sales day and access checks';
      await require('./sales-day.cjs')({ actors, base, id });
    }
    step = 'First sale';
    const ids = await require('./first-sale.cjs')({ actors, b, base, id });
    if (extended) {
      const context = require('./sales-day.cjs').syntheticContext({ actors, base, id });
      step = 'Commercial handoff and reporting hierarchy';
      await require('./role-handoff.cjs')({ ...context, ids });
      if (process.env.NEXUS_DRILL_FIXTURES === '1') {
        step = 'Restored seller read';
        await require('./restore-sale.cjs')(context, ids['deals/[id]']);
        step = 'Dashboard export and access revocation';
        await require('./dashboard-handoff.cjs')(context);
      }
      step = 'Custom module governance';
      await require('./governance.cjs')({ ...context, newAdminSession: async () => {
        // A separate browser context signs in normally. Copying storage here
        // would make a browser-local column preference look portable.
        const device = await b.newPage();
        try {
          await device.setViewportSize({width:390,height:844});
          await device.goto(base + '/login');
          await device.locator('form input[type=email]').fill(email);
          await device.locator('form input[type=password]').fill(pw);
          const [response] = await Promise.all([
            device.waitForResponse(r => r.url().endsWith('/auth/login') && r.request().method() === 'POST'),
            device.locator('form button[type=submit]').click(),
          ]);
          assert(response.ok(), 'Fresh device login ' + response.status());
          const claims = JSON.parse(Buffer.from((await response.json()).data.accessToken.split('.')[1], 'base64url'));
          assert.equal(claims.sub, context.uid(actors.SUPER_ADMIN));
          await device.waitForURL(u => !u.pathname.includes('login'));
          await device.getByRole('button', {name:'Reject non-essential'}).click({timeout:3500}).catch(() => {});
          return device;
        } catch (error) {
          await device.close();
          throw error;
        }
      } });
    }
    step='Marketing and support';
    await require('./operations.cjs')({actors,base,id});
    // Each isolated browser context exercises the Arabic locale at phone width.
    // Change only the locale cookie, never the tenant or another actor's settings.
    for (const [role, actor] of Object.entries(actors)) {
      step = role + ' narrow RTL keyboard';
      p = actor.p;
      await p.setViewportSize({ width: 390, height: 844 });
      await p.context().addCookies([{ name: 'NEXUS_LOCALE', value: 'ar', url: base + '/' }]);
      await p.goto(base + '/dashboard');
      await p.locator('html[lang="ar"][dir="rtl"]').waitFor({ state: 'attached' });
      const target = p.getByRole('navigation', { name: 'إجراءات مساحة العمل' })
        .locator('a[href="' + destinations[role] + '"]');
      await target.waitFor();
      await target.focus();
      await p.keyboard.press('Shift+Tab');
      await p.keyboard.press('Tab');
      assert(await target.evaluate(el => document.activeElement === el), 'Keyboard focus did not return');
      const bounds = await target.boundingBox();
      assert(bounds && bounds.width > 0 && bounds.x >= -1 && bounds.x + bounds.width <= 391,
        'Workspace action clipped on a narrow screen');
      await p.keyboard.press('Enter');
      await p.waitForURL(base + destinations[role]);
      await p.locator('main h1:visible, main h2:visible').first().waitFor();
      assert.equal(await p.locator('html').getAttribute('dir'), 'rtl');
      console.log('Verified narrow RTL keyboard navigation', role);
    }
    if (extended && process.env.NEXUS_DRILL_FIXTURES === '1') {
      // Same disposable runner checks as the entitlement fixture above.
      step = 'Invitation and self-service password recovery';
      const recipient = 'join' + id + '@example.test';
      const mailbox = (kind, path) => {
        const link = require('node:child_process').execFileSync('docker', [
          'exec', '-i', 'nexus-postgres', 'psql', '-XAtq', '-U', 'nexus',
          '-d', 'nexus_auth', '-v', 'ON_ERROR_STOP=1', '-v', 'email=' + email,
          '-v', 'recipient=' + recipient, '-v', 'kind=' + kind,
        ], {encoding:'utf8', input: `
          SELECT m.payload->>'actionUrl' FROM "OutboxMessage" m
          JOIN "User" u ON u."tenantId" = m."tenantId"
          WHERE u.email = :'email' AND m.payload->>'to' = :'recipient'
          AND m.payload->>'notificationType' = :'kind'
          ORDER BY m."createdAt" DESC LIMIT 1;`}).trim();
        assert(link && URL.canParse(link), 'Expected a valid ' + kind + ' link');
        const url = new URL(link);
        assert(url.origin === 'https://drill.invalid' && url.pathname === path && url.searchParams.has('token'), kind);
        return base + url.pathname + url.search;
      };
      await api('/invitations', {email:recipient, roleIds:[roles.find(r => r.name === 'SALES_REP').id]});
      await adminPage.setViewportSize({width:1280,height:900});
      await adminPage.context().addCookies([{name:'NEXUS_LOCALE',value:'en',url:base+'/'}]);
      await adminPage.goto(base + '/settings/users');
      await adminPage.getByLabel('Invitation email', {exact:true}).fill(recipient);
      await adminPage.getByRole('button', {name:'Find invitation',exact:true}).click();
      await adminPage.getByText(recipient, {exact:false}).filter({hasText:/Expires/}).first().waitFor();
      adminPage.once('dialog', dialog => dialog.accept());
      const [revoked] = await Promise.all([
        adminPage.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes('/invitations/')),
        adminPage.getByRole('button', {name:'Revoke invitation',exact:true}).click(),
      ]);
      assert(revoked.ok());
      await adminPage.getByText('No pending invitations found.',{exact:true}).waitFor();
      await api('/invitations', {email:recipient, roleIds:[roles.find(r => r.name === 'SALES_REP').id]});
      const join = await b.newPage();
      const submit = async (page, endpoint) => {
        const [r] = await Promise.all([
          page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/auth/' + endpoint)),
          page.locator('form button[type=submit]').click(),
        ]);
        assert(r.ok(), endpoint + ' ' + r.status());
      };
      const fillPasswords = async (page, password) => {
        await page.locator('form input[type=password]').first().fill(password);
        await page.locator('form input[type=password]').nth(1).fill(password);
      };
      await join.goto(mailbox('organization.invitation', '/accept-invitation'));
      await join.locator('input[name=firstName]').fill('Pilot');
      await join.locator('input[name=lastName]').fill('Joiner');
      await fillPasswords(join, pw);
      await submit(join, 'invite/accept');
      await join.close();
      const recover = await b.newPage();
      await recover.goto(base + '/forgot-password');
      await recover.locator('form input[type=email]').fill(recipient);
      await submit(recover, 'forgot-password');
      const next = 'Zz4!' + require('crypto').randomBytes(15).toString('hex');
      await recover.goto(mailbox('password.reset', '/reset-password'));
      await fillPasswords(recover, next);
      await submit(recover, 'reset-password');
      await recover.close();
      const fresh = await b.newPage();
      await fresh.goto(base + '/login');
      await fresh.locator('form input[type=email]').fill(recipient);
      await fresh.locator('form input[type=password]').fill(next);
      await submit(fresh, 'login');
      await fresh.waitForURL(u => u.pathname !== '/login');
      await fresh.close();
      console.log('Verified invitation, password recovery and fresh rep login');
    }
    assert.deepEqual(deniedNotifications, [], 'Notification permissions disagreed with navigation');
    console.log('PASS');
  } catch (e) {
    // Raw Playwright errors can include a buyer's bearer link, PII or the entire DOM.
    const source = e.stack?.match(/(role-walk|restore-sale|sales-day|role-handoff|dashboard-handoff|governance|first-sale|operations)\.cjs:\d+/)?.[0];
    console.log('failure', step, e.name, source ?? 'browser action');
    process.exitCode = 1;
  } finally {
    await b.close();
  }
})();
