'use strict';

const assert = require('node:assert/strict');

// Isolated QA tenant only. Needs one free custom_modules plan slot.
// req(actor, path, data?) returns envelope.data using the actor's authenticated BFF session.
module.exports = async function governance({ actors, base, req, uid, id, newAdminSession }) {
  assert.ok(base === 'https://pilot.test' || /^http:\/\/(?:127\.0\.0\.1:\d+|localhost:3100)$/.test(base), 'Expected disposable host');
  assert.match(String(id), /^\d+$/);
  const { SUPER_ADMIN: admin, ADMIN: reviewer, SALES_REP: rep, READ_ONLY: reader } = actors;
  const claims = actor => JSON.parse(Buffer.from(actor.token.split('.')[1], 'base64url'));
  const tenant = claims(admin).tenantId;
  assert.ok(tenant);
  for (const [actor, role, prefix] of [[admin,'SUPER_ADMIN','qa'], [reviewer,'ADMIN','admin'], [rep,'SALES_REP','sales_rep'], [reader,'READ_ONLY','read_only']]) {
    const jwt = claims(actor);
    assert.ok(uid(actor) && jwt.tenantId === tenant && jwt.roles.includes(role) &&
      jwt.email === prefix + id + '@example.test', 'Expected a synthetic actor');
  }

  async function call(actor, path, method, expected, data) {
    const cookies = await actor.p.context().cookies(base);
    const res = await actor.p.request.fetch(base + '/bff/' + path, {
      method, data, maxRedirects: 0,
      headers: { Authorization: 'Bearer ' + actor.token, Origin: base,
        'x-csrf-token': cookies.find(c => c.name === 'csrf_token_client')?.value || '' },
    });
    assert.equal(res.status(), expected, method + ' ' + path.split('/').slice(3,4).join('') +
      ' returned ' + res.status() + ', expected ' + expected);
    return res.json();
  }
  // Publish into only the fresh synthetic tenant. Verify the actual field
  // registry after each step rather than accepting the promotion status alone.
  if (process.env.NEXUS_DRILL_FIXTURES === '1') {
    assert.notEqual(uid(admin),uid(reviewer));
    const key='qaTier'+id;
    const field={entityType:'contact',apiKey:key,name:'Pilot tier',fieldType:'text'};
    const registry=async()=> (await req(reviewer,'metadata/custom-fields?entityType=contact')).filter(f=>f.apiKey===key);
    const stage='metadata/environments/sandbox/changes';
    const proposals='metadata/promotions';
    const create={operation:'create',objectType:'customField',after:field};
    assert.deepEqual(await registry(),[]);
    await call(admin,'metadata/environments/production/changes','POST',409,create);
    await call(reader,stage,'POST',403,create);
    async function publish(change) {
      const draft=await req(admin,stage,change);
      const proposal=await req(admin,proposals,{source:'sandbox',changeIds:[draft.id]});
      const path=proposals+'/'+proposal.id;
      const diff=await req(reviewer,path+'/diff');
      assert.equal(diff.current.length,1);
      assert.equal(diff.current[0].objectKey,'contact.'+key);
      assert.equal(diff.current[0].operation,change.operation);
      await call(admin,path+'/approve','POST',409,{});
      await call(reviewer,path+'/apply','POST',409,{});
      await call(rep,path+'/approve','POST',403,{});
      assert.equal((await req(reviewer,path+'/approve',{})).approvedBy,uid(reviewer));
      assert.equal((await req(reviewer,path+'/apply',{})).status,'applied');
      await call(reviewer,path+'/apply','POST',409,{});
      return path;
    }
    const original=await publish(create);
    const [first]=await registry();
    assert.equal(first.name,'Pilot tier');
    await call(admin,stage,'POST',409,create);
    const renamed=await publish({...create,operation:'update',after:{...field,name:'Reviewed tier'}});
    assert.equal((await registry())[0].name,'Reviewed tier');
    await call(reviewer,original+'/revert','POST',409,{});
    assert.equal((await registry())[0].name,'Reviewed tier');
    assert.equal((await req(reviewer,renamed+'/revert',{})).status,'reverted');
    const [restored]=await registry();
    assert.equal(restored.id,first.id);
    assert.equal(restored.name,first.name);
    assert.equal((await req(reviewer,original+'/revert',{})).status,'reverted');
    assert.deepEqual(await registry(),[]);
    await call(reviewer,original+'/revert','POST',409,{});
    console.log('Verified sandbox diff, second-admin review, publish, stale rollback refusal and inverse on the live field registry');
  }
  if (process.env.NEXUS_DRILL_FIXTURES === '1') {
    const screen=base+'/settings/sandbox-promotions';
    const button=(parent,name)=>parent.getByRole('button',{name,exact:true});
    const submit=async(page,control,path)=>{
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && new URL(r.url()).pathname==='/bff/metadata'+path),
        control.click(),
      ]);
      assert(response.ok(), 'Promotion control '+response.status());
      return (await response.json()).data;
    };
    await admin.p.goto(screen);
    async function stage(label){
      await admin.p.getByLabel('Field label').fill(label);
      const draft=await submit(admin.p,button(admin.p,'Stage field'),'/environments/sandbox/changes');
      await admin.p.getByRole('checkbox',{name:new RegExp(label)}).waitFor();
      return draft;
    }
    const first=await stage('Pilot colour');
    const second=await stage('Pilot region');
    await admin.p.getByRole('checkbox',{name:/Pilot colour/}).check();
    const request=await submit(admin.p,button(admin.p,'Request Promotion'),'/promotions');
    assert.deepEqual(request.changeIds,[first.id]);
    await reviewer.p.goto(screen);
    const pane=reviewer.p.locator('[data-promotion="'+request.id+'"]');
    const path='/promotions/'+request.id;
    await submit(reviewer.p,button(pane,'Approve'),path+'/approve');
    await submit(reviewer.p,button(pane,'Apply to Production'),path+'/apply');
    const fields=()=>req(reviewer,'metadata/custom-fields?entityType=contact');
    const live=await fields();
    assert(live.some(row=>row.name==='Pilot colour') && !live.some(row=>row.name==='Pilot region'));
    await submit(reviewer.p,button(pane,'Revert'),path+'/revert');
    assert(!(await fields()).some(row=>row.name==='Pilot colour'));
    const staged=await req(admin,'metadata/environments/sandbox/changes?status=pending');
    assert(staged.some(row=>row.id===second.id));
    console.log('Verified UI selective staging, independent approval, publish and revert');
  }
  const root = 'metadata/custom-modules';
  const capacity = await req(admin, root + '/capacity');
  assert.ok(capacity.allowed, 'QA plan requires a free custom_modules slot');
  const apiName = 'Governance' + id;
  const mod = await req(admin, root, {
    label: 'Equipment review ' + id, pluralLabel: 'Equipment reviews ' + id, apiName, isActive: true,
  });
  const route = root + '/' + mod.id;
  const fields = route + '/fields';
  const views = route + '/column-views';
  const records = route + '/records';
  const address = base + '/modules/' + apiName;
  const catalog = actor => req(actor, views);
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  const message = response => response.error?.message ?? response.message;
  try {
    const data = [];
    for (let i = 1; i <= 40; i++) {
      const type = i === 1 ? {apiName:'amount', type:'NUMBER', required:true} :
        i === 2 ? {apiName:'doubled', type:'FORMULA', formula:'amount * 2'} :
          {apiName:'field' + i, type:'TEXT'};
      data.push(await req(admin, fields, { ...type, label: 'Review field ' + i, sortOrder: i }));
    }
    const identities = data.map(row => row.id);
    assert.equal(new Set(identities).size, 40);
    assert.deepEqual((await req(admin, fields)).map(row => row.id), identities);
    const ordered = [...identities].reverse();
    const reorder = list => ({ order: list.map((fieldId, sortOrder) => ({ id: fieldId, sortOrder })) });
    await call(reader, fields + '/' + identities[0], 'PATCH', 403, {label:'Unauthorized'});
    await call(reader, fields + '/reorder', 'PATCH', 403, reorder(ordered));
    await call(reader, views, 'GET', 403);
    await call(reader, records, 'POST', 403, {values:{amount:4}});
    await call(admin, fields + '/reorder', 'PATCH', 200, reorder(ordered));
    assert.deepEqual((await req(rep, fields)).map(row => row.id), ordered);
    await call(admin, fields + '/reorder', 'PATCH', 200, reorder(identities));
    assert.deepEqual((await req(admin, fields)).map(row => row.id), identities);
    const formulaGuard = await call(admin, fields + '/' + identities[0], 'DELETE', 422);
    assert.match(message(formulaGuard), /formula doubled/i);

    const privateView = await req(admin, views, {name:'Private review', fieldIds:identities, shared:false});
    const shared = await req(admin, views, {name:'Team review', fieldIds:ordered, shared:true});
    const readTeam = async actor => (await catalog(actor)).views.find(v => v.id === shared.id);
    const repCatalog = await catalog(rep);
    assert.equal(repCatalog.canShare, false);
    assert.ok(!repCatalog.views.some(v => v.id === privateView.id));
    const team = await readTeam(rep);
    assert.deepEqual(team.fieldIds, ordered);
    const compact = [identities[39], identities[0], identities[1]];
    const update = {version:team.version, fieldIds:compact};
    await call(rep, views, 'POST', 403, {name:'Unauthorized',fieldIds:compact,shared:true});
    await call(rep, views + '/' + shared.id, 'PATCH', 409, update);
    await call(admin, views + '/' + shared.id, 'PATCH', 200, update);
    await call(admin, views + '/' + shared.id, 'PATCH', 409, { ...update, fieldIds:identities });
    assert.deepEqual((await readTeam(rep)).fieldIds, compact);
    const sharedGuard = await call(admin, fields + '/' + identities[39], 'DELETE', 422);
    assert.match(message(sharedGuard), /shared view/i);
    const version = (await readTeam(admin)).version;
    await call(admin, views + '/' + shared.id, 'PATCH', 200, {version, fieldIds:ordered});
    assert.deepEqual((await readTeam(rep)).fieldIds, ordered);
    console.log('Verified 40-field catalog, schema reorder, private and shared views, stale writes and reader denials');

    await call(admin, records, 'POST', 422, {values:{field3:'Missing mandatory amount'}});
    const saved = await req(admin, records, {values:{amount:7, field3:'Synthetic review'}});
    assert.equal(saved.data.doubled, 14);
    const recordPath = records + '/' + saved.id;
    await call(rep, recordPath, 'GET', 404);
    await call(admin, recordPath, 'PATCH', 200, {values:{amount:11}});
    const revised = await req(admin, recordPath);
    assert.equal(revised.data.doubled, 22);
    const matching = async actor => (await req(actor, root + '/search?q=Synthetic%20review'))
      .hits.filter(hit => hit.id === saved.id && hit.apiName === apiName);
    assert.equal((await matching(admin)).length, 1);
    assert.equal((await matching(rep)).length, 0);
    const second = await req(admin, records, {values:{amount:4, field3:'Other review'}});
    const secondPath = records + '/' + second.id;
    const stamp = ({id,updatedAt}) => ({id,updatedAt});
    const change = {field:'amount',value:13,rows:[stamp(revised),stamp(second)]};
    const correct = records + '/correct';
    await call(reader, correct, 'POST', 403, change);
    const preview = await req(admin, correct, change);
    assert.deepEqual(preview.map(row => row.status), ['ready','ready']);
    assert.equal((await req(admin, recordPath)).data.amount, 11);
    await call(admin, secondPath, 'PATCH', 200, {values:{amount:8}});
    const commit = {...change,preview:false};
    const outcomes = await req(admin, correct, commit);
    assert.deepEqual(outcomes.map(row => row.status), ['saved','conflict']);
    assert.equal((await req(admin, recordPath)).data.doubled, 26);
    assert.equal((await req(admin, secondPath)).data.doubled, 16);
    assert.deepEqual((await req(admin, correct, commit)).map(row => row.status), ['conflict','conflict']);
    console.log('Verified scoped search, bulk preview, stale row isolation, formula recomputation and replay');

    // Select the last catalog field, hide one, move another and persist through navigation.
    const page = admin.p;
    await page.goto(address, {waitUntil:'domcontentloaded'});
    await button(page,'Columns').click();
    await button(page,'Select all columns').click();
    await page.getByRole('checkbox',{name:'Review field 3',exact:true}).uncheck();
    await button(page,'Move Review field 2 up').click();
    await button(page,'Apply columns').click();
    const verifySelection = async () => {
      await page.getByRole('columnheader',{name:'Review field 40',exact:true}).waitFor();
      const headings = (await page.getByRole('columnheader').allTextContents())
        .map(text => text.trim()).filter(text => /^Review field /.test(text));
      assert.equal(headings.length,39);
      assert.deepEqual(headings.slice(0,3),['Review field 2','Review field 1','Review field 4']);
      assert.ok(!headings.includes('Review field 3'));
    };
    await verifySelection();
    await page.reload({waitUntil:'domcontentloaded'});
    await verifySelection();
    const mobile = await newAdminSession();
    try {
      await mobile.goto(address, {waitUntil:'domcontentloaded'});
      await button(mobile,'Saved views').click();
      const view = name => mobile.getByRole('listitem').filter({has:mobile.getByText(name,{exact:true})});
      await view('Private review').waitFor();
      await button(view('Team review'),'Use view').click();
      const headings = mobile.getByRole('columnheader',{name:/^Review field /});
      await headings.nth(39).waitFor();
      assert.equal((await headings.first().textContent()).trim(), 'Review field 40');
      await mobile.reload({waitUntil:'domcontentloaded'});
      await headings.nth(39).waitFor();
      assert.equal((await headings.first().textContent()).trim(), 'Review field 40');
      await verifySelection();
      console.log('Verified private and shared views after fresh mobile sign-in and independent desktop selection');
    } finally {
      await mobile.close();
    }
    await button(page,'Columns').click();
    await button(page,'Reset to default').click();
    await page.reload({waitUntil:'domcontentloaded'});
    await page.getByRole('columnheader',{name:'Review field 3',exact:true}).waitFor();
    assert.equal(await page.getByRole('columnheader',{name:'Review field 40',exact:true}).count(),0);

    await req(admin, recordPath + '/archive', {archived:true});
    assert.equal((await matching(admin)).length, 0);
    assert.equal((await req(admin, correct, {...commit,rows:[stamp(revised)]}))[0].status, 'unavailable');
    const archivedGuard = await call(admin, fields + '/' + identities[2], 'DELETE', 422);
    assert.match(message(archivedGuard), /saved values/i);
    await req(admin, recordPath + '/archive', {archived:false});
    const restored = await req(admin, recordPath);
    assert.equal(restored.data.field3, 'Synthetic review');
    assert.equal(restored.data.doubled, 26);
    assert.equal((await matching(admin)).length, 1);
    console.log('Verified mandatory fields, scoped record reads, column edits across reload, formula updates and archived values');
  } finally {
    // Preserve the synthetic audit trail but return the active module slot.
    await call(admin, route, 'PATCH', 200, {isActive:false});
    await call(rep, views, 'GET', 404);
  }
};
