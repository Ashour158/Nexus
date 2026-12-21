// Run from apps/web after building Next. No external providers or customer records.
// Fixtures model explicit API responses, including partial failure and recovery.
import {createRequire} from 'node:module';
const require = createRequire(process.cwd()+'/package.json');
const {chromium} = require('playwright');
const next=require('next');
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

const host = '127.0.0.1';
const listen = async server => {
  server.listen(0, host);
  await once(server, 'listening');
  return 'http://' + host + ':' + server.address().port;
};
process.env.NODE_ENV = 'production';
process.env.NEXT_TELEMETRY_DISABLED = '1';
const server = createServer();
const base = await listen(server);
const app = next({ dev: false, hostname: host, port: server.address().port });
let browser;
const jobs = [];
const counters = {};
const sent = key => counters[key] = (counters[key] || 0) + 1;
const today = new Date().toISOString();
const paged = data => ({ data, page: 1, limit: 100, totalPages: 1, total: data.length });
try {
  await app.prepare();
  server.on('request', app.getRequestHandler());
  browser = await chromium.launch();
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await ctx.addInitScript(() => localStorage.setItem('nexus_cookie_consent', 'rejected'));
  await ctx.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const method = req.method();
    const raw = (json, status = 200) => route.fulfill({ status, json });
    const ok = data => raw({ success: true, data });
    const reject = () => raw({ success: false, error: { message: 'Fixture failure' } }, 502);
    if (p === '/api/auth/session/refresh') return ok({});
    if (url.origin === base && !p.startsWith('/api/') && !p.startsWith('/bff/')) return route.continue();
    if(p==='/api/onboarding') return raw({ completed:true, steps:{}, cohorts:[{role:'SALES_REP',month:'2026-12',started:2,activated:1}] });
    if(p==='/api/operations') {
      if(method==='POST') { sent(req.postDataJSON().action);return raw({success:true}); }
      const row={source:'erp',record:'row1',label:'Invoice ERP-5',date:today,href:'/integrations',events:[]};
      return raw({unavailable:['mail'],rows:[{
        ...row,owner:counters.CLAIM?'user':undefined,status:counters.RETRY_REQUESTED?'SYNCED':'FAILED',
        evidence:counters.RETRY_REQUESTED?'2 posting attempts':'1 posting attempt',retry:!counters.RETRY_REQUESTED,
      }]});
    }
    if(p==='/api/auth/data-ownership/users')return ok([{id:'old',firstName:'Old',lastName:'Owner',isActive:false},{id:'new',firstName:'New',lastName:'Owner',isActive:true}]);
    if(p==='/api/auth/data-ownership/jobs')return ok(jobs);
    if(p==='/api/auth/data-ownership/transfer'||p==='/api/auth/gdpr/export') {
      const transfer=p.endsWith('/transfer');
      counters[transfer?'transfer':'privacy']=req.postDataJSON();
      const job={id:transfer?'transfer1':'export1',kind:transfer?'TRANSFER':'EXPORT',status:'COMPLETED',
        summary:transfer?'Transferred 3 accounts':'Exported one CRM contact',createdAt:today,attempts:1,requestedBy:'user'};
      jobs.unshift(job); return ok(job);
    }
    if(p==='/api/auth/data-ownership/jobs/export1/result') return ok({contacts:[{id:'buyer'}]});
    if(p==='/api/data/imports') return sent('upload')===1?ok({totalRows:3,duplicates:[{row:3,originalRow:2,reason:'Same deal'}]}):raw({jobId:'j'});
    if(p==='/api/data/imports/j') return ok({status:'COMPLETED',imported:1,failed:1,totalRows:2,errors:[{row:3,error:'Invalid amount'}]});
    if(p==='/api/contacts') return ok(paged([{id:'c',firstName:'Sales',lastName:'Buyer',mobileE164:'+201012345678'}]));
    if(p.endsWith('/whatsapp/window'))return ok({state:'TemplateOnly'});
    if(p.endsWith('/whatsapp/templates'))return ok([{name:'follow_up',category:'UTILITY',language:'en_US',body:'Hi {{2}}, review {{1}} today, {{2}}.'}]);
    if(p.endsWith('/invoices/i1')) return ok({id:'i1',status:'PARTIAL',invoiceNumber:'INV-1',currency:'EGP',total:'990.00',paidAmount:'400.00'});
    if(p.endsWith('/invoices/i1/settlement'))return ok({netPayableAmount:'990.00',pendingChequeAmount:'50.00',outstandingAmount:'540.00',cheques:[],proofs:[]});
    if(p.endsWith('/invoices/i1/proofs')){counters.proof=req.postDataJSON();return reject()}
    if(p.startsWith('/api/')||p.startsWith('/bff/')||url.origin!==base)return ok([]);
    return route.continue();
  });
  const go = async path => { await page.goto(base + path, { waitUntil: 'domcontentloaded' }); };
  const click = name => page.getByRole('button', { name, exact: typeof name === 'string' }).first().click();
  const see = async text => page.getByText(text).first().waitFor();
  await ctx.addCookies([{ url:base, name:"nexus_token", value:"qa-session", httpOnly:true }]);
  await ctx.addCookies(['nexus_session', 'nexus_onboarding_seen'].map(name => ({ url: base, name, value: '1' })));
  await ctx.addInitScript(() => {
    sessionStorage.setItem('nexus-auth', JSON.stringify({ state: {
      tenantId: 'demo', userId: 'user', email: 'salma@example.test', displayName: 'Salma Ali',
      permissions: ['*'], roles: ['SUPER_ADMIN'],
    }, version: 0 }));
  });
  const check=async(name,action)=>{errors.length=0;try{await action();assert.deepEqual(errors,[]);console.log('PASS',name)}catch(e){console.error('FAIL',name,e.message,errors,(await page.locator('body').innerText()).slice(-640));process.exitCode=1}};
  await check('operations shows incomplete sources, audited claim and retry',async()=>{
    await go('/settings/operations');
    await see('Unavailable services');
    await click('Assign to me');
    await page.getByRole('button',{name:'Assign to me'}).waitFor({state:'hidden'});
    await click('Retry');
    await see('No matching records');
    await page.getByLabel('Include completed').check();
    await see('SYNCED');await see('2 posting attempts');
    assert.equal(counters.CLAIM,1);assert.equal(counters.RETRY_REQUESTED,1);
  });
  await check('departing owner and protected export',async()=>{
    await go('/settings/data-privacy');
    await page.getByLabel('Current owner').selectOption('old');
    await page.getByLabel('New owner').selectOption('new');
    await click('Transfer selected records');await see('Transferred 3 accounts');
    assert.equal(counters.transfer.toUserId,'new');assert.equal(counters.transfer.modules.length,5);
    await page.getByLabel('Email or CRM profile ID').fill('buyer@example.test');
    await click('Prepare JSON export');await see('Exported one CRM contact');
    assert.equal(counters.privacy.subjectEmail,'buyer@example.test');
    const file=page.waitForEvent('download');await click('Download JSON');
    assert.equal((await file).suggestedFilename(),'crm-profiles-export1.json');
  });
  await check('deal recovery',async()=>{
    await go('/settings/migration');await click('Deals');await click('Next: Upload File');
    await page.getByLabel('Choose CSV').setInputFiles({name:'Q.csv',mimeType:'text/csv',buffer:Buffer.from('Opportunity Name,accountId,amount,currency\r\nA,c1,1,USD\r\nA,c1,1,USD\r\nB,c1,bad,USD')});
    await click('Preview Import');await see('2 of 3 selected');await click('Start Import');await see('Partially imported');await click('Upload corrected CSV');
    assert.equal(counters.upload,2);await see('B2B SaaS');
  });
  await check('expired WhatsApp session',async()=>{
    await go('/messages/whatsapp');await page.getByText('Sales Buyer').first().click();
    await page.getByLabel('Approved template').selectOption('follow_up/en_US');
    assert.equal(await page.getByLabel('WhatsApp message').count(),0);
    await page.getByLabel('Variable 2').fill('Alex');await page.getByLabel('Variable 1').fill('Q-18');await see('Hi Alex, review Q-18 today, Alex.');
  });
  await check('failed settlement keeps proof',async()=>{
    await go('/invoices/settlement?invoiceId=i1');await see('EGP 540.00');
    const proof=page.getByLabel('Transfer reference');await proof.fill('TRX-4');
    await page.getByLabel('Amount (EGP)').first().fill('12.90');
    await page.getByLabel('Stored document key').fill('docs/4');await page.getByLabel('File name').fill('proof.pdf');await click('Submit proof');
    // The shared Next route announcer also has role=alert. Only this mutation's
    // failure proves the request finished and its form values were retained.
    await page.getByRole('alert').filter({ hasText: 'Fixture failure' }).waitFor();
    assert.equal(counters.proof.amount,'12.90');
    assert.equal(await proof.inputValue(),'TRX-4');
  });
} finally {await browser?.close();server.close();await app.close();process.exit(process.exitCode||0)}