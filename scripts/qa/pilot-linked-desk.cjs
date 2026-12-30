const {chromium,assert,check}=require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE,'isolated-service-fixture');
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
   stage='authorized ticket data';
   const tickets=()=>desk.evaluate(async()=>{
     const response=await fetch('/api/tickets',{headers:{'X-Tenant-ID':'desk26'},cache:'no-store',redirect:'manual'});
     return {status:response.status,rows:response.ok && Array.isArray((await response.json()).data)};
   });
   assert.deepEqual(await tickets(),{status:200,rows:true});
   await admin.reload({waitUntil:'domcontentloaded'});
   await command(admin,'Revoke access');
   stage='revoked ticket data';
   assert.ok([401,403].includes((await tickets()).status));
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