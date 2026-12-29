// Synthetic pilot only. The three origins are loopback SSH forwards, never production.
const { chromium } = require(require.resolve('playwright', { paths: [__dirname + '/../../apps/web'] }));
const fs = require('node:fs');
const assert = require('node:assert/strict');
const password = fs.readFileSync(0, 'utf8').trim();
assert(password, 'Supply the isolated fixture password on stdin');
// Run only on a disposable copy with one eligible employee and an isolated Desk tenant.
assert.equal(process.env.PILOT_LINKED_DESK,'isolated-service-fixture');
async function check(browser,surface,role,lang,deny=false){
  const p=await browser.newPage({baseURL:'http://127.0.0.1:'+(57500+surface),locale:lang});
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
(async()=>{
 const browser=await chromium.launch();
 let stage='sign in';
 try {
   const admin=await check(browser,0,'super_admin','en');
   const agent=await check(browser,0,'customer_success','en');
   stage='staff settings';
   await admin.goto('/settings/users',{waitUntil:'domcontentloaded'});
   const command=async (page,text)=>{
     stage=text;
     const [response]=await Promise.all([
       page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/api/service-workspace',{timeout:14000}),
       page.getByRole('button',{name:text,exact:true}).first().click({timeout:13000})]);
     assert(response.ok());
     console.log(text,response.status());
   };
   const link=agent.locator('a[title="Service Desk"]');

   await admin.getByRole('button',{name:/Invite agent|Revoke access/}).first().waitFor();
   if(await admin.getByText('Revoke access',{exact:true}).count())await command(admin,'Revoke access');
   stage='deny before invitation';
   await check(browser,1,'customer_success','en',true);
   await command(admin,'Invite agent');
   stage='deny pending';
   await check(browser,1,'customer_success','en',true);
   await agent.reload({waitUntil:'domcontentloaded'});
   await command(agent,'Accept Desk invitation');
   stage='link after acceptance';
   await link.first().waitFor({state:'attached',timeout:12000});
   assert.equal(await link.first().getAttribute('href'),'https://desk.example.test/tickets');
   console.log('PASS staff link with no credentials');
   stage='linked staff sign in';
   const desk=await check(browser,1,'customer_success','en');
   await desk.goto('/tickets',{waitUntil:'domcontentloaded'});
   assert.equal(new URL(desk.url()).pathname,'/tickets');
   await desk.reload({waitUntil:'domcontentloaded'});
   assert.equal(new URL(desk.url()).pathname,'/tickets');
   await admin.reload({waitUntil:'domcontentloaded'});
   await command(admin,'Revoke access');
   stage='revocation';
   await agent.reload({waitUntil:'domcontentloaded'});
   await agent.waitForTimeout(2000);

   assert.equal(await link.count(),0);
   const state=await agent.evaluate(async()=> (await (await fetch('/api/service-workspace')).json()).data.status);
   assert.equal(state,'none');
   await desk.reload({waitUntil:'domcontentloaded'});
   await desk.waitForURL(u=>u.pathname.includes('/login'));
   await check(browser,1,'customer_success','en',true);
   console.log('PASS revoked link, existing session and fresh sign-in');
 }catch(e){console.error('FAILED',stage,e.name);process.exitCode=1;}
 finally{await browser.close();}
})();