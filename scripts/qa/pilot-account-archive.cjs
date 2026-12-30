// Disposable sales tenant only. No hard deletion or purge.
const {chromium,assert,check}=require('./pilot-browser.cjs');
assert.equal(process.env.PILOT_FIXTURE,'isolated-sales-fixture');
(async()=>{
  const browser=await chromium.launch();
  let stage='login';
  try{
    const p=await check(browser,0,'super_admin','en');
    p.setDefaultTimeout(35000);
    const name='Archive review '+Date.now()+' '+require('node:crypto').randomUUID().slice(0,6);
    const origin='http://127.0.0.1:57500';
    const waitFor=(suffix,method='POST')=>p.waitForResponse(r=>r.request().method()===method &&
      new URL(r.url()).origin===origin && /^\/(bff|api)\//.test(new URL(r.url()).pathname) && new URL(r.url()).pathname.endsWith(suffix));
    const success=async r=>{
      console.log(stage,r.status());
      assert(r.ok());
      const body=await r.json();
      assert(body.success);
      return body.data;
    };
    stage='create account via form';
    await p.goto('/accounts/new');
    await p.locator('form input[name=name]').fill(name);
    await p.locator('form select[name=currency]').selectOption('USD');
    const [created]=await Promise.all([waitFor('/accounts'),p.getByRole('button',{name:'Save account',exact:true}).click()]);
    const account=await success(created);
    assert.equal(account.name,name);
    assert(/^[a-zA-Z0-9_-]+$/.test(account.id));
    await p.waitForURL(u=>u.pathname==='/accounts/'+account.id);
    const endpoint=origin+'/bff/crm/accounts/'+account.id;
    stage='verify disposable account';
    const [detail]=await Promise.all([waitFor('/accounts/'+account.id,'GET'),p.reload()]);
    const before=await success(detail);
    assert.equal(before.name,name);
    assert.equal(before.id,account.id);
    stage='archive only new account via UI';
    await p.goto('/accounts/'+account.id);
    await p.getByRole('button',{name:'Archive account',exact:true}).click();
    const [archived]=await Promise.all([waitFor('/accounts/'+account.id,'DELETE'),
      p.getByRole('button',{name:'Archive',exact:true}).click()]);
    await success(archived);
    await p.waitForURL(u=>u.pathname==='/accounts');
    const bin='/recycle-bin/accounts/'+account.id;
    const row=p.getByRole('row').filter({hasText:name});
    const button=label=>row.getByRole('button',{name:label,exact:true});
    const refresh=async()=>{
      const [list]=await Promise.all([waitFor('/recycle-bin','GET'),p.goto('/recycle-bin',{waitUntil:'domcontentloaded'})]);
      const result=await success(list);
      const item=result.items.find(i=>i.id===account.id&&i.module==='accounts');
      assert(item&&item.label===name);
      await row.waitFor();
      return item;
    };
    const changeHold=async label=>{
      await button(label).click();
      const modal=p.getByRole('dialog').filter({hasText:name});
      const [response]=await Promise.all([waitFor(bin+'/hold'),modal.getByRole('button',{name:'Confirm',exact:true}).click()]);
      const changed=await success(response);
      assert.equal(changed.id,account.id);
      await button(label).waitFor({state:'detached'});
      return changed;
    };
    stage='open source archive';
    assert.equal((await refresh()).archiveHeldAt,null);
    stage='UI place hold';
    const placed=await changeHold('Place hold');
    assert(placed.archiveHeldAt);
    stage='reload held row';
    assert.equal((await refresh()).archiveHeldAt,placed.archiveHeldAt);
    await button('Release hold').waitFor();
    assert.equal(await button('Restore').count(),0);
    stage='held source restoration refused';
    const denial=await p.evaluate(async path=>{
      const csrf=document.cookie.split('; ').find(v=>v.startsWith('csrf_token_client='))?.split('=')[1];
      const res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',
        ...(csrf?{'x-csrf-token':csrf}:{})},body:'{}',redirect:'error'});
      return res.status;
    },endpoint+'/restore');
    console.log(stage,denial);
    assert([404,409,422].includes(denial));
    stage='UI release hold';
    assert.equal((await changeHold('Release hold')).archiveHeldAt,null);
    stage='reload released row';
    assert.equal((await refresh()).archiveHeldAt,null);
    stage='UI restore';
    const [restored]=await Promise.all([waitFor(bin+'/restore'),button('Restore').click()]);
    const record=await success(restored);
    assert.equal(record.id,account.id);
    await row.waitFor({state:'detached'});
    stage='reopen restored account';
    const [read]=await Promise.all([waitFor('/accounts/'+account.id,'GET'),p.goto('/accounts/'+account.id)]);
    const after=await success(read);
    assert.equal(after.id,account.id);
    assert.equal(after.name,name);
    if (before.code) assert.equal(after.code,before.code);
    await p.getByText(name,{exact:true}).first().waitFor();
    console.log('PASS archive hold, release, restoration, same source account',name);
  }catch(err){
    console.error('FAIL',stage,err.name,String(err.message).split('\n')[0].slice(0,160));
    process.exitCode=1;
  }finally{await browser.close()}
})();
