const {chromium,assert,check}=require('./pilot-browser.cjs');
const fs=require('node:fs');
assert.equal(process.env.PILOT_FIXTURE,'isolated-sales-fixture');
(async()=>{
// Observational only. A rendered route is not evidence that a transaction succeeded.
const registry=fs.readFileSync(require('node:path').resolve(__dirname,'../../apps/web/src/config/module-registry.ts'),'utf8');
const routes=[...new Set(Array.from(registry.matchAll(/href:\s*['"](\/[a-z0-9/-]*)['"]/gi),m=>m[1]))].filter(r=>!r.startsWith('//')).sort();
assert(routes.length && process.argv.length>2);
const browser=await chromium.launch();
try{
for(const role of process.argv.slice(2)){
 assert(/^[a-z_]+$/.test(role));
 const p=await check(browser,0,role,'en');
 const crawl=async tab=>{
   tab.setDefaultTimeout(13000);
   for(;;){
     const route=queue.shift();
     if(!route)break;
     const issues=new Set(); const fail=r=>{let u=new URL(r.url());if(r.status()>=400&&/^\/(api|bff)\//.test(u.pathname))issues.add(r.status()+' '+u.pathname.split('/').slice(0,3).join('/'))};
     tab.on('response',fail);
     const result={role,route};
     try{
       const response=await tab.goto(route,{waitUntil:'domcontentloaded'});
       result.http=response.status();
       await tab.waitForTimeout(1500);
       result.redirected=new URL(tab.url()).pathname!==route;
       const txt=await tab.locator('body').innerText();
       result.kind=/sign in to|forbidden|access denied|permission denied|don't have permission|do not have permission/i.test(txt)?'restricted':/Application error|Internal Server Error|not found|something went wrong|failed to load|currently unavailable|temporarily unavailable|could not load|unable to load/i.test(txt)?'error':txt.length<35?'empty':'rendered';
     }catch(e){result.kind=e.name}
     tab.off('response',fail);
     console.log(JSON.stringify({...result,issues:[...issues]}));
   }
 };
 const queue=routes.slice();
 await Promise.all([crawl(p),crawl(await p.context().newPage())]);
 await p.context().close();
}
}finally{await browser.close()}
})();