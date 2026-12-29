const {chromium,assert,check}=require('./pilot-browser.cjs');
const fs=require('node:fs');
assert.equal(process.env.PILOT_FIXTURE,'isolated-sales-fixture');
(async()=>{
const b=await chromium.launch();
try {
 const p=await check(b,0,'super_admin','en');
 p.on('response',r=>{if(r.url().includes('/api/reporting/')) console.log(r.request().method(),r.status(),new URL(r.url()).pathname.split('/').slice(0,4).join('/'))});
 await p.goto('/reporting',{waitUntil:'domcontentloaded'});
 await p.getByText('New CRM report',{exact:true}).click();
 const marker='English pilot '+Date.now();
 await p.getByLabel('Report name').fill(marker);
 await p.getByLabel('Count all matching records by').selectOption('status');
 await p.getByText('Save and run',{exact:true}).click();
 await p.getByText('Export full saved report').waitFor();
 await p.waitForTimeout(1000);
 assert(await p.locator('table tbody tr').count()>0);
 for(const name of ['CSV','XLSX']){
   const [d]=await Promise.all([p.waitForEvent('download',{timeout:12000}),p.getByRole('button',{name,exact:true}).click()]);
   const bytes=fs.readFileSync(await d.path());
   assert(bytes.length>0);
   if(name==='XLSX') assert.equal(bytes.subarray(0,2).toString(),'PK');
   console.log('download',name,bytes.length);
   if(name==='CSV')console.log('group counts',bytes.toString().split(/\r?\n/).map(x=>Number(x.split(',').at(-1)?.replaceAll('"',''))).filter(Number.isFinite));
 }
 await p.reload({waitUntil:'domcontentloaded'});
 await p.getByRole('button',{name:marker}).click();
 await p.getByText('Export full saved report').waitFor();
 console.log('PASS reopen');
} catch(e){console.log('fail',e.name);process.exitCode=1}finally{await b.close()}
})();