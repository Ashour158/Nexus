'use strict';
// Run from role-walk.cjs in an isolated workspace. No arbitrary remote hosts,
// previously provisioned workspaces, or externally deliverable accounts.
const assert = require('node:assert/strict');

function syntheticContext({ actors, base, id }) {
  assert.match(base, /^(?:http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)|https:\/\/pilot\.test)$/);
  assert.equal(base, new URL(base).origin);
  assert.match(String(id), /^\d+$/);
  const claims = a => JSON.parse(Buffer.from(a.token.split('.')[1], 'base64url'));
  const tenant = claims(actors.SUPER_ADMIN).tenantId;
  assert(tenant);
  for (const [role, actor] of Object.entries(actors)) {
    const jwt = claims(actor);
    const prefix = role === 'SUPER_ADMIN' ? 'qa' : role.toLowerCase();
    assert(jwt.email === prefix + id + '@example.test', 'Expected fresh test actor');
    assert(jwt.tenantId === tenant && jwt.roles.includes(role), 'Actor belongs to a different tenant or role');
    assert.match(jwt.sub, /^[a-zA-Z0-9_-]+$/);
    assert.equal(new URL(actor.p.url()).origin, base);
  }
  const req = async (actor, path, data) => {
    assert(Object.values(actors).includes(actor));
    const target = new URL(base + '/bff/' + path);
    assert(target.origin === base && target.pathname.startsWith('/bff/'));
    const cookies = await actor.p.context().cookies(base);
    const r = await actor.p.request.fetch(target.href, {
      method: data == null ? 'GET' : 'POST', data, maxRedirects: 0,
      headers: { Origin: base, Authorization: 'Bearer ' + actor.token,
        'x-csrf-token': cookies.find(c => c.name === 'csrf_token_client')?.value || '' },
    });
    assert(r.ok(), 'Fixture request returned ' + r.status());
    const json = await r.json();
    assert(json.success !== false && Object.hasOwn(json, 'data'), 'Missing fixture payload');
    return json.data;
  };
  return { actors, base, id, req, uid: actor => claims(actor).sub };
}

// Let the first PATCH reach the real service, then drop only the browser's
// acknowledgement. An accidental retry must fail the drill without a second write.
function loseAccountReceipt(url) {
  const proof = { attempts: 0, reads: 0 };
  const intercept = async route => {
    const request = route.request();
    if (request.url() !== url) return route.continue();
    if (request.method() !== 'PATCH') {
      if (proof.committed && request.method() === 'GET') proof.reads++;
      return route.continue();
    }
    proof.attempts++;
    if (proof.attempts !== 1) return route.abort('failed');
    proof.revision = request.headers()['if-match'];
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
    proof.status = response.status();
    if (proof.status !== 200) return route.fulfill({ response });
    const body = await response.json();
    if (body.success) proof.committed = body.data;
    return route.abort('failed');
  };
  return { proof, intercept };
}

module.exports = async function salesDay(input) {
  const { actors, base, req, uid, id } = syntheticContext(input);
  const { SALES_MANAGER: manager, SALES_REP: seller, READ_ONLY: reader, SUPER_ADMIN: admin } = actors;
  const origin = new URL(base).origin;
  for (const a of [manager, seller, reader, admin]) assert.equal(new URL(a.p.url()).origin, origin);
  const failed = [], results = [];
  const log = data => console.log(JSON.stringify({probe:'sales-day',...data}));
  // One action is one deliberate UI interaction, irrespective of keystrokes.
  // Exclude fixture creation, direct API replays and scripted page visits.
  let actions, started;
  const act = async (type, perform) => {
    if (!actions.length) started = performance.now();
    actions.push(type);
    return perform();
  };
  const measure = () => ({
    steps:actions.length, actions:[...actions],
    interactionMs:actions.length ? Math.round(performance.now()-started) : null,
  });
  let stage = '';
  const check = async (name, fn) => {
    const t = Date.now();
    actions = [];
    stage = 'begin';
    try {
      const extra = await fn();
      results.push(name);
      log({name,status:'pass',ms:Date.now()-t,...measure(),...extra});
    } catch (e) {
      failed.push(name);
      log({name,status:'fail',stage,ms:Date.now()-t,...measure(),error:e.name,
        line:Number(e.stack?.match(/sales-day\.cjs:(\d+)/)?.[1])||0,
        http:Number(String(e.message).match(/\b([45]\d\d)\b/)?.[1])||undefined});
    }
  };
  const btn = (root,name) => root.getByRole('button',{name,exact:true});
  const go = async (actor,path) => {
    const p = actor.p;
    const r = await p.goto(origin+path,{waitUntil:'domcontentloaded',timeout:75000});
    assert.equal(r.status(),200);
    await p.locator('main').first().waitFor();
    return p;
  };
  const day = async (actor,viaLink=true) => {
    const p = await go(actor,viaLink?'/dashboard':'/dashboard/sales');
    if (viaLink) {
      const nav = p.getByRole('navigation',{name:'Workspace actions'});
      await act('open-sales',()=>nav.locator('a[href="/dashboard/sales"]').click());
      await p.waitForURL(u=>u.pathname==='/dashboard/sales');
    }
    const control=btn(p.locator('.sales-dashboard'),'My day');
    await control.waitFor();
    if(await control.getAttribute('aria-pressed')!=='true') await act('my-day',()=>control.click());
    const grid=p.locator('.sales-dashboard .dayGrid:visible');
    await grid.waitFor();
    return grid;
  };
  const row=(grid,title)=>grid.locator('button.taskLine').filter({hasText:title});
  const choose=async(grid,title)=>{
    const item=row(grid,title);
    await act('select-item',()=>item.click());
    assert.equal(await item.getAttribute('aria-pressed'),'true');
    const panel=grid.locator('.taskDetail');
    await panel.getByRole('heading',{name:title,exact:true}).waitFor();
    return panel;
  };
  const wire=async(actor,method,suffix,trigger)=>{
    const [r]=await Promise.all([actor.p.waitForResponse(r=>r.request().method()===method &&
      new URL(r.url()).pathname.endsWith(suffix),{timeout:45000}),trigger()]);
    log({stage,http:r.status(),method});
    assert.equal(r.status(),200);
    const body=await r.json();
    assert.equal(body.success,true);
    return {data:body.data,request:r.request()};
  };
  async function direct(actor,method,path,data,expected,revision) {
    const cookies=await actor.p.context().cookies(origin);
    const r=await actor.p.request.fetch(origin+path,{method,data,maxRedirects:0,
      headers:{Authorization:'Bearer '+actor.token, Origin:origin,
        'x-csrf-token':cookies.find(c=>c.name==='csrf_token_client')?.value||'',
        ...(revision?{'If-Match':JSON.stringify(revision)}:{})}});
    log({stage,http:r.status(),method});
    assert.equal(r.status(),expected);
    const body=await r.json();
    if(expected===200) {assert.equal(body.success,true);return body.data;}
    assert(!body.data && body.success!==true);
  }
  const taskPath=a=>'/bff/crm/activities/'+a.id;
  const read=(actor,a)=>req(actor,'crm/activities/'+a.id);
  const account=(a,tag)=>req(a,'crm/accounts',{ownerId:uid(a),currency:'USD',name:'Synthetic sales '+tag+' '+id});
  const activity=(a,acc,tag,type='TASK',priority='URGENT',minutes=60)=>req(a,'crm/activities',{
    ownerId:uid(a),accountId:acc.id,subject:'Sales day '+tag+' '+id,type,priority,
    dueDate:new Date(Date.now()+minutes*60000).toISOString(),
  });
  let task,call,acc;
  await check('My Day seller entry and cross-source priority',async()=>{
    stage='create seller fixtures';
    acc=await account(seller,'seller');
    task=await activity(seller,acc,'proposal');
    call=await activity(seller,acc,'scheduled call','CALL','NORMAL',-30);
    stage='seller workspace navigation';
    const grid=await day(seller);
    await row(grid,task.subject).waitFor();
    await row(grid,call.subject).waitFor();
    stage='rank calls and tasks';
    const lines=await grid.locator('button.taskLine').allTextContents();
    const index=title=>lines.findIndex(t=>t.includes(title));
    assert(index(call.subject)>=0 && index(call.subject)<index(task.subject));
    const panel=await choose(grid,call.subject);
    await btn(panel,'Log Call').waitFor();
    await act('advance',()=>btn(grid,'Next item').press('Enter'));
    assert.equal(await row(grid,call.subject).getAttribute('aria-pressed'),'false');
    assert.equal(await grid.locator('button.taskLine[aria-pressed=true]').count(),1);
  });

  await check('Read-only task controls and API refusal',async()=>{
    assert(task);
    stage='reader sales navigation';
    const grid=await day(reader,false);
    await grid.locator('a[href="/tasks"]').waitFor();
    assert.equal(await grid.getByRole('button',{name:/Reassign|Reschedule|Mark done|Complete and schedule/}).count(),0);
    const before=await read(seller,task);
    stage='reader denied PATCH reschedule';
    await direct(reader,'PATCH',taskPath(task)+'/reschedule',{dueDate:new Date(Date.now()+7200000).toISOString()},403,before.updatedAt);
    stage='reader denied PATCH owner';
    await direct(reader,'PATCH',taskPath(task),{ownerId:uid(manager)},403,before.updatedAt);
    stage='reader denied POST complete';
    await direct(reader,'POST',taskPath(task)+'/complete',{outcome:'FULFILLED'},403);
    const after=await read(seller,task);
    assert.deepEqual([after.ownerId,after.updatedAt,after.dueDate,after.status],[before.ownerId,before.updatedAt,before.dueDate,before.status]);
  });

  await check('Seller snooze, optimistic conflict and reload',async()=>{
    assert(task);
    stage='mobile seller selection';
    const p=seller.p, prior=p.viewportSize();
    try {
      await p.setViewportSize({width:390,height:844});
      const grid=await day(seller,false);
      const panel=await choose(grid,task.subject);
      const before=await read(seller,task);
      stage='snooze action';
      const {data,request}=await wire(seller,'PATCH','/activities/'+task.id+'/reschedule',()=>act('snooze',()=>btn(panel,'+30 min').click()));
      const snooze = measure();
      assert.equal(request.headers()['if-match'],JSON.stringify(before.updatedAt));
      assert.equal(Date.parse(data.dueDate)-Date.parse(before.dueDate),1800000);
      await grid.getByText(/Rescheduled/).first().waitFor();
      assert.equal(await row(grid,task.subject).getAttribute('aria-pressed'),'false');
      stage='stale revision';
      await direct(seller,'PATCH',taskPath(task)+'/reschedule',{dueDate:new Date(Date.parse(data.dueDate)+3600000).toISOString()},412,before.updatedAt);
      stage='persisted due date';
      const reloaded=await day(seller,false);
      const time=row(reloaded,task.subject).locator('time');
      await time.waitFor();
      assert.equal(Date.parse(await time.getAttribute('datetime')),Date.parse(data.dueDate));
      assert.equal((await read(seller,task)).dueDate,data.dueDate);
      return {snooze};
    } finally { if(prior)await p.setViewportSize(prior); }
  });

  await check('No answer callback and duplicate submission replay',async()=>{
    assert(task && acc);
    stage='outcome selection';
    const grid=await day(seller,false);
    const panel=await choose(grid,task.subject);
    await act('choose-outcome',()=>panel.getByLabel('Task outcome').selectOption('NO_ANSWER'));
    const subject='Sales day return call '+id;
    await act('name-callback',()=>panel.getByLabel('Follow-up task').fill(subject));
    stage='complete and schedule';
    const {request}=await wire(seller,'POST','/activities/'+task.id+'/complete',()=>act('schedule',()=>btn(panel,'Complete and schedule').click()));
    const completion=measure();
    const body=request.postDataJSON();
    assert.equal(body.outcome,'NO_ANSWER');
    assert(body.followUp?.requestId && Date.parse(body.followUp.dueDate)>Date.now());
    stage='replay original submission';
    await direct(seller,'POST',taskPath(task)+'/complete',body,200);
    const done=await read(seller,task);
    assert.equal(done.status,'COMPLETED');
    assert.equal(done.outcome,'NO_ANSWER');
    assert(Number.isFinite(Date.parse(done.completedAt)));
    assert(Date.parse(done.completedAt)>=Date.parse(done.createdAt));
    stage='reconcile callback in CRM and Tasks';
    const page=await req(seller,'crm/activities?accountId='+acc.id+'&limit=100');
    assert.equal(page.total,page.data.length);
    const follow=page.data.filter(a=>a.customFields?.followUpOf===task.id);
    log({stage:'callback-reconciliation',scheduled:follow.length,duplicates:Math.max(0,follow.length-1)});
    assert.equal(follow.length,1);
    assert.equal(follow[0].subject,subject);
    assert.equal(follow[0].ownerId,uid(seller));
    assert.equal(Date.parse(follow[0].dueDate),Date.parse(body.followUp.dueDate));
    const reloaded=await day(seller,false);
    await row(reloaded,subject).waitFor();
    assert.equal(await row(reloaded,task.subject).count(),0);
    const p=await go(seller,'/tasks');
    await p.getByText(subject,{exact:true}).first().waitFor();
    stage='verify customer timeline after reload';
    const accountPage = await go(seller, '/accounts/' + acc.id);
    const {data:timeline} = await wire(seller, 'GET', '/accounts/' + acc.id + '/timeline',
      () => act('verify-timeline',()=>btn(accountPage, 'Timeline').click()));
    const original = timeline.data.filter(e => e.id === 'activity:' + task.id);
    const callbacks = timeline.data.filter(e => e.id === 'activity:' + follow[0].id);
    assert.equal(original.length, 1);
    assert.equal(callbacks.length, 1);
    assert.equal(original[0].metadata.status, 'COMPLETED');
    assert.equal(callbacks[0].actorId, uid(seller));
    assert.equal(Date.parse(callbacks[0].metadata.dueDate), Date.parse(body.followUp.dueDate));
    assert.equal(callbacks[0].metadata.status, follow[0].status);
    for (const title of ['TASK: ' + task.subject, 'TASK: ' + subject]) {
      const entry = accountPage.locator('main').getByText(title, {exact: true});
      await entry.waitFor();
      assert.equal(await entry.count(), 1);
    }
    return {completion,callbacks:follow.length, timelineCallbacks:callbacks.length,duplicateCallbacks:Math.max(0,follow.length-1)};
  });

  await check('Tasks callback after a lost acknowledgement',async()=>{
    stage='open seller task and cancel';
    const source=await activity(seller,acc,'callback request');
    const p=await go(seller,'/tasks');
    const item=p.getByRole('row').filter({has:btn(p,source.subject)});
    const dialog=p.getByRole('dialog',{name:'Complete task'});
    const open=()=>act('open-completion',()=>btn(item,'Complete').click());
    await open();
    await act('cancel',()=>btn(dialog,'Cancel').click());
    await dialog.waitFor({state:'hidden'});
    assert.equal((await read(seller,source)).updatedAt,source.updatedAt);
    await open();
    stage='validate callback';
    await act('select-callback',()=>dialog.getByLabel('Task outcome').selectOption('CALLBACK_REQUESTED'));
    const title='Sales day requested callback '+id;
    await act('set-title',()=>dialog.getByLabel('Follow-up task').fill(title));
    const submit=()=>act('submit-callback',()=>btn(dialog,'Complete and schedule').click());
    const suffix=taskPath(source)+'/complete';
    const url=origin+suffix;
    let posted, committed;
    const intercept=async route=>{
      if(route.request().method()!=='POST') return route.continue();
      if(posted) return route.abort('failed');
      posted=route.request().postDataJSON();
      const response=await route.fetch({maxRedirects:0,maxRetries:0});
      if(response.status()!==200)return route.fulfill({response});
      committed=(await response.json()).data;
      return route.abort('failed');
    };
    stage='drop successful completion response';
    await p.route(url,intercept);
    try {
      await submit();
      await dialog.getByText(/Could not confirm completion/).waitFor();
      assert.equal(committed?.id,source.id);
      assert.equal(committed.status,'COMPLETED');
      assert.equal(posted.followUp.subject,title);
      assert.ok(posted.followUp.requestId);
    } finally { await p.unroute(url,intercept); }
    stage='retry original request';
    const {data,request}=await wire(seller,'POST',suffix,submit);
    assert.deepEqual(request.postDataJSON(),posted);
    assert.equal(data.completedAt,committed.completedAt);
    await dialog.waitFor({state:'hidden'});
    stage='refuse conflicting replay';
    await direct(seller,'POST',suffix,{...posted,followUp:{...posted.followUp,subject:'Changed title'}},409);
    stage='read back dated callback and timeline';
    const saved=await read(seller,source);
    assert.equal(saved.outcome,'CALLBACK_REQUESTED');
    const rows=await req(seller,'crm/activities?accountId='+acc.id+'&limit=100');
    assert.equal(rows.data.length,rows.total);
    const matches=rows.data.filter(r=>r.customFields?.followUpOf===source.id);
    assert.equal(matches.length,1);
    const [next]=matches;
    assert.equal(next.subject,title);
    assert.equal(next.ownerId,uid(seller));
    assert.equal(Date.parse(next.dueDate),Date.parse(posted.followUp.dueDate));
    const events=await req(seller,'crm/accounts/'+acc.id+'/timeline');
    assert.equal(events.data.filter(e=>e.id==='activity:'+source.id && e.metadata.status==='COMPLETED').length,1);
    assert.equal(events.data.filter(e=>e.id==='activity:'+next.id && e.metadata.dueDate===next.dueDate).length,1);
    await p.reload({waitUntil:'domcontentloaded'});
    await btn(p,title).waitFor();
    assert.equal(await btn(p,title).count(),1);
    console.log('Verified Tasks cancellation, lost acknowledgement, retry, conflict and one dated callback on timeline');
  });

  await check('Manager transfer and recipient My Day',async()=>{
    stage='manager fixtures';
    const company=await account(manager,'manager');
    const transfer=await activity(manager,company,'handoff');
    stage='manager workspace navigation';
    const grid=await day(manager);
    const panel=await choose(grid,transfer.subject);
    stage='eligible assignees';
    const select=panel.getByLabel('New owner');
    await act('choose-owner',()=>select.selectOption(uid(seller)));
    assert.equal(await select.locator('option[value="'+uid(reader)+'"]').count(),0);
    stage='transfer task';
    const {data,request}=await wire(manager,'PATCH','/activities/'+transfer.id,()=>act('transfer',()=>btn(panel,'Reassign').click()));
    const transferTime=performance.now();
    const transferMetrics=measure();
    assert.equal(request.headers()['if-match'],JSON.stringify(transfer.updatedAt));
    assert.equal(data.ownerId,uid(seller));
    await row(grid,transfer.subject).waitFor({state:'detached'});
    stage='recipient verification';
    assert.equal((await read(seller,transfer)).ownerId,uid(seller));
    stage='handoff without account access';
    const access=await req(seller,'crm/accounts/'+company.id+'/visibility');
    assert.equal(access.readable,false,'Task ownership must not transfer the manager account');
    let detailRequests=0;
    const observe=r=>{
      if(new URL(r.url()).pathname==='/bff/crm/accounts/'+company.id) detailRequests++;
    };
    seller.p.on('request',observe);
    try {
      const received=await day(seller,false);
      await row(received,transfer.subject).waitFor();
      const visibleMs=Math.round(performance.now()-transferTime);
      assert.equal(await row(received,transfer.subject).count(),1);
      const handedOff=await choose(received,transfer.subject);
      await handedOff.getByText('Account unavailable in your scope',{exact:true}).waitFor();
      assert.equal(await handedOff.getByText(company.name,{exact:true}).count(),0);
      assert.equal(await btn(handedOff,'Log Call').count(),0);
      assert.equal(detailRequests,0,'Private account fetched from My Day');
      return {transfer:transferMetrics,recipientVisibleMs:visibleMs};
    } finally {
      seller.p.off('request',observe);
    }
  });

  await check('Account save after lost acknowledgement', async () => {
    stage = 'open current seller account';
    assert(acc);
    const url = origin + '/bff/crm/accounts/' + acc.id;
    const path = '/accounts/' + acc.id;
    const { data: before } = await wire(seller, 'GET', '/bff/crm' + path, () => go(seller, path));
    assert.equal(before.id, acc.id);
    const p = seller.p;
    const { proof, intercept } = loseAccountReceipt(url);
    const nextName = 'Reconciled seller ' + id;
    await p.route(url, intercept);
    try {
      stage = 'drop receipt after real account edit';
      await act('edit-account', () => btn(p, 'Edit Account').click());
      const form = p.locator('form').filter({ has: btn(p, 'Save Changes') });
      await act('change-name', () => form.locator('input[name="name"]').fill(nextName));
      await act('save-account', () => btn(form, 'Save Changes').click());
      await p.getByText('Checked the account. Your changes are present.', { exact: true }).waitFor({ timeout: 45000 });
      assert.equal(proof.status, 200);
      assert.equal(proof.revision, JSON.stringify(before.updatedAt));
      assert.equal(proof.committed?.id, acc.id);
      assert.equal(proof.committed.name, nextName);
      assert(proof.reads > 0);
      assert.equal(await btn(p, 'Save Changes').count(), 0);
      stage = 'reload after lost receipt';
      const { data: after } = await wire(seller, 'GET', '/bff/crm' + path, () => p.reload({waitUntil:'domcontentloaded'}));
      assert.equal(after.name, nextName);
      assert.equal(after.tenantId, before.tenantId);
      assert(Date.parse(after.updatedAt) > Date.parse(before.updatedAt));
      await p.locator('main h1').filter({hasText:nextName}).first().waitFor();
      assert.equal(proof.attempts, 1, 'Unexpected PATCH replay');
      return { writes: proof.attempts, verified: true };
    } finally {
      await p.unroute(url, intercept);
    }
  });
  const models='/api/ai/models';
  const list=()=>direct(admin,'GET',models,undefined,200);
  const identity=rows=>rows.map(m=>[m.id,m.isActive,m.version]);
  await check('AI settings denied for seller',async()=>{
    stage='seller settings denial';
    const p=await go(seller,'/settings/ai-models');
    await p.getByText(/have access to this page|access denied|permission denied|access restricted|restricted settings|not authorized/i).first().waitFor({timeout:5000});
    assert.equal(await p.getByRole('button',{name:/Retrain|Roll back/}).count(),0);
    stage='admin baseline';
    const before=identity(await list());
    stage='seller model denial';
    await direct(seller,'GET',models,undefined,403);
    await direct(seller,'POST',models+'/retrain',{kind:'deal_win'},403);
    await direct(seller,'POST',models+'/rollback',{activeId:require('node:crypto').randomUUID()},403);
    assert.deepEqual(identity(await list()),before);
  });
  await check('AI admin training controls and persisted result',async()=>{
    stage='admin model list';
    const {data:before}=await wire(admin,'GET',models,()=>go(admin,'/settings/ai-models'));
    const p=admin.p;
    await p.getByRole('heading',{name:'AI Models',exact:true}).waitFor();
    await btn(p,'Retrain lead_conversion').waitFor();
    stage='admin deal training';
    const {data:result}=await wire(admin,'POST',models+'/retrain',()=>act('retrain',()=>btn(p,'Retrain deal_win').click()));
    assert.equal(result.kind,'deal_win');
    assert.equal(typeof result.trained,'boolean');
    if (!result.trained) {
      stage='low data preservation';
      assert.match(result.reason,/labelled|single|mixed|only one outcome/i);
      await p.getByText('No change to the deal_win model.',{exact:true}).waitFor();
      await p.getByText(result.reason,{exact:true}).waitFor();
      assert.deepEqual(identity(await list()),identity(before));
      return {branch:'low-data',rollback:'not exercised'};
    }
    stage='trained result';
    const current=(await list()).find(m=>m.kind==='deal_win' && m.isActive);
    assert(current && current.version===result.version && current.metrics?.holdout>0);
    await p.getByText('Retrained the deal_win model.',{exact:true}).waitFor();
    const modelRow=p.locator('tbody tr').filter({hasText:'deal win'}).filter({has:btn(p,'Roll back')});
    await modelRow.getByText(/Held out/).waitFor();
    stage='rollback cancellation';
    await act('review-rollback',()=>btn(modelRow,'Roll back').click());
    await act('cancel-rollback',()=>btn(modelRow,'Cancel').click());
    assert.equal((await list()).find(m=>m.kind==='deal_win' && m.isActive)?.id,current.id);
    stage='rollback and replay';
    await act('review-rollback',()=>btn(modelRow,'Roll back').click());
    await wire(admin,'POST',models+'/rollback',()=>act('confirm-rollback',()=>btn(modelRow,'Confirm rollback').click()));
    await direct(admin,'POST',models+'/rollback',{activeId:current.id},409);
    const {data:after}=await wire(admin,'GET',models,()=>p.reload({waitUntil:'domcontentloaded'}));
    assert.deepEqual(identity(after.filter(m=>m.isActive)),identity(before.filter(m=>m.isActive)));
    assert.equal(after.find(m=>m.id===current.id)?.isActive,false);
    return {branch:'trained',rollback:'verified'};
  });
  log({passed:results.length,failed:failed.length});
  if(failed.length)throw Error('Sales probe failed: '+failed.join(', '));
  return {passed:results.length};
};

module.exports.syntheticContext = syntheticContext;
module.exports.loseAccountReceipt = loseAccountReceipt;
