// Synthetic pilot only. The three origins are loopback SSH forwards, never production.
const { chromium } = require(require.resolve('playwright', { paths: [__dirname + '/../../apps/web'] }));
const fs = require('node:fs');
const assert = require('node:assert/strict');
const password = fs.readFileSync(0, 'utf8').trim();
assert(password, 'Supply the isolated fixture password on stdin');
// Run only on a disposable copy with one eligible employee and an isolated Desk tenant.
assert(['isolated-service-fixture','isolated-sales-fixture'].includes(process.env.PILOT_FIXTURE));
async function check(browser,surface,role,lang,deny=false){
  const p=await (await browser.newContext({baseURL:'http://127.0.0.1:'+(57500+surface),locale:lang})).newPage();
  p.setDefaultTimeout(20000);
  await p.goto('/login',{waitUntil:'networkidle'});
  await p.waitForTimeout(700);
  await p.fill('input[type=email]',role+'@example.test');
  if(surface) await p.fill('#tenant-slug','desk26');
  await p.fill('input[type=password]',password);
  const [reply]=await Promise.all([
    p.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname.endsWith('/login')),
    p.locator('button[type=submit]').first().click()
  ]);
  console.log(surface?'Desk':'CRM',role,reply.status());
  if(deny){
    assert.equal(reply.status(),403);
    await p.context().close();
    return;
  }
  assert.equal(reply.status(),200);
  await p.waitForURL(u=>!u.pathname.includes('/login'),{waitUntil:'commit'});
  await p.waitForTimeout(1800);
  const privacy=p.getByRole('button',{name:'Reject non-essential',exact:true});
  if(await privacy.isVisible())await privacy.click();
  return p;
}
module.exports={chromium,assert,check};
