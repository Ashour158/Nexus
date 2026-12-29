// Synthetic pilot only. The three origins are loopback SSH forwards, never production.
const { chromium } = require(require.resolve('playwright', { paths: [__dirname + '/../../apps/web'] }));
const fs = require('node:fs');
const assert = require('node:assert/strict');
const password = fs.readFileSync(0, 'utf8').trim();
assert(password, 'Supply the isolated fixture password on stdin');
const groups = [
  ['super_admin','admin','sales_manager','sales_rep','customer_success','finance','marketing','read_only'],
  ['super_admin','admin','manager','team_lead','senior_agent','agent','junior_agent','approver','read_only_auditor','customer'],
  ['buyer1','buyer2'],
];
async function check(browser, surface, role, lang) {
  const url = 'http://127.0.0.1:' + (57500 + surface);
  const p = await browser.newPage({ baseURL: url, locale: lang, viewport: {width:1280,height:840} });
  const result = {surface:['crm','desk','portal'][surface],role,lang,errors:[],pass:false};
  const start = Date.now();
  let stage = 'login form';
  p.setDefaultTimeout(45000);
  p.on('request', req => {
    if(req.method()==='POST' && new URL(req.url()).pathname.endsWith('/login')) result.submitted=true;
  });
  const portal = surface===2;
  const negative = role==='customer';
  try {
    await p.context().addCookies([{name:surface?'NEXT_LOCALE':'NEXUS_LOCALE',value:lang,url}]);
    await p.goto(portal?'/portal/login':'/login',{waitUntil:'domcontentloaded'});
    await p.waitForLoadState('networkidle');
    await p.waitForTimeout(650);
    if(portal && await p.locator('html').getAttribute('lang')!==lang) {
      await p.locator('button').filter({hasText:lang==='ar'?/العربية/:/English/}).first().click();
      await p.waitForTimeout(900);
    }
    await p.fill('input[type=email]',role+'@example.test');
    if(surface===1) await p.fill('#tenant-slug','desk26');
    await p.fill('input[type=password]',password);
    assert.equal(await p.locator('input[type=email]').inputValue(),role+'@example.test');
    assert.equal(await p.locator('input[type=password]').inputValue(),password);
    stage='authenticate';
    const [response]=await Promise.all([
      p.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname.endsWith('/login')),
      portal ? p.locator('#portal-login-password').press('Enter') : p.locator('button[type=submit]').first().click(),
    ]);
    result.status=response.status();
    if(negative){
      assert([401,403].includes(result.status));
      await p.waitForTimeout(600);
      assert(new URL(p.url()).pathname.endsWith('/login'));
    } else {
      assert(response.ok());
      stage='open workspace';
      await p.waitForURL(u=>!u.pathname.includes('/login'),{waitUntil:'commit'});
      p.on('response',r=>{if(r.status()>=500 && r.url().includes('/api/')) result.errors.push(r.status())});
      await p.waitForTimeout(1400);
      await p.reload({waitUntil:'domcontentloaded'});
      await p.waitForTimeout(1800);
      assert(!new URL(p.url()).pathname.includes('/login'));
      assert((await p.locator('body').innerText()).trim().length>35);
      assert.equal(result.errors.length,0);
    }
    stage='language and direction';
    result.locale = await p.locator('html').getAttribute('lang');
    result.direction=await p.evaluate(()=>getComputedStyle(document.body).direction);
    assert(result.locale?.startsWith(lang));
    assert.equal(result.direction,lang==='ar'?'rtl':'ltr');
    if (result.status === 200) assert(result.submitted);
    result.pass=true;
  } catch (err) {result.failedAt=stage;result.failure=err.name} finally {
    result.elapsedMs=Date.now()-start;
    await p.context().close();
    console.log(JSON.stringify(result));
    if(!result.pass) process.exitCode=1;
  }
}
(async()=>{
 const browser=await chromium.launch();
 try{
   const filter=process.argv.slice(2);
   for (const v of filter) assert(groups.some((g,s)=>g.some(role=>v===s+'-'+role)), 'Invalid pilot role');
   for (const lang of ['en','ar']) for(let i=0;i<10;i++)for(const [s,roles] of groups.entries()){
     if(roles[i] && (!filter.length||filter.includes(s+'-'+roles[i]))) await check(browser,s,roles[i],lang);
   }
 }finally{await browser.close()}
})().catch(()=>{console.error('Pilot runner could not finish');process.exitCode=1});
