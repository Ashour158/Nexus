const {chromium,assert,check}=require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE,'isolated-sales-fixture');
(async()=>{
const b=await chromium.launch();
try{
const p=await check(b,0,'super_admin','en');
p.on('response',r=>{ if(r.status()>=400)console.log(r.status(),new URL(r.url()).pathname.slice(0,44)) });
await p.goto('/settings/coding-rules',{waitUntil:'domcontentloaded'});
const row=p.locator('tbody tr').first();
const ref=await row.locator('td').first().innerText();
assert(ref);
await row.getByRole('button',{name:'Archive',exact:true}).click();
await p.getByText(ref,{exact:true}).first().waitFor({state:'hidden'});
await p.reload({waitUntil:'domcontentloaded'});
await p.getByRole('button',{name:'Archived',exact:true}).click();
await p.locator('tbody tr').filter({hasText:ref}).getByRole('button',{name:'Restore'}).click();
await p.getByText(ref,{exact:true}).first().waitFor({state:'hidden'});
await p.reload({waitUntil:'domcontentloaded'});
await p.getByText(ref,{exact:true}).first().waitFor();
console.log('PASS archive and restore preserved reference');
for(const kind of ['CONTACT','LEAD','DEAL','ACTIVITY','TASK','RFQ','QUOTE','ORDER','PRODUCT','CONTRACT','INVOICE']){
 await p.locator('select').first().selectOption(kind);
 let total=0;
 for(let group=0;group<20;group++){
  const [reply]=await Promise.all([p.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/settings/reference-repair')),p.getByRole('button',{name:group?'Check next group':'Check references',exact:true}).click()]);
  if(!reply.ok()){throw Error('Group was not saved');}
  const data=(await reply.json()).data;
  total+=data.checked;
  if(!data.after){console.log(kind,total);break;}
  assert(group<19,'Fixture exceeds pilot limit');
 }
}
}catch(e){console.log('failure',e.name);process.exitCode=1}finally{await b.close()}
})();