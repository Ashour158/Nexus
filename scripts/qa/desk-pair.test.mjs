import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepare } from './desk-pair.mjs';
function pair() {
  return {
    pairId: 'pair',
    epoch: 1,
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    crmTenantId: 'one',
    deskTenantId: 'two',
    crmOrigin: 'https://crm.example.test',
    deskOrigin: 'https://desk.example.test',
    crmApproval: 'approvalA',
    deskApproval: 'approvalB',
    crmEntitled: true,
    deskEntitled: true,
    links: [
      {
        accountId: 'a',
        requesterId: 'person',
        requesterEmail: 'user@example.test',
        confirmed: true,
        scopes: ['account', 'referral', 'summary', 'create'],
        crmActors: ['crm-user'],
        deskActors: ['agent'],
      },
    ],
  };
}
test('CRM receives no requester identity, grants match and rotate', () => {
  const source = pair();
  const { crm, desk } = prepare([source]);
  assert.equal(crm[0].secret, desk[0].secret);
  assert.notEqual(crm[0].secret, prepare([source]).crm[0].secret);
  assert.equal(JSON.stringify(crm).includes('requester'), false);
  assert.equal(desk[0].links[0].requesterId, 'person');
});
for (const [label, mutate] of Object.entries({
  approval: (x) => (x.crmApproval = x.deskApproval),
  plan: (x) => (x.deskEntitled = false),
  scheme: (x) => (x.crmOrigin = 'http://crm.example.test'),
  expiry: (x) => (x.expiresAt = new Date(0).toISOString()),
  scope: (x) => (x.links[0].scopes = ['create']),
  unverified: (x) => (x.links[0].confirmed = false),
  empty: (x) => (x.links[0].crmActors = []),
  collision: (x) => x.links.push({ ...x.links[0], accountId: 'other' }),
})) {
  test('reject ' + label, () => {
    const x = pair();
    mutate(x);
    assert.throws(() => prepare([x]));
  });
}

test('separates equipment authority from conversations and requester identity', () => {
  const input = pair();
  input.assetOrigin = 'https://assets.example.test';
  input.links[0].customerId = 'c';
  input.links[0].scopes.push('units', 'conversation', 'attachment', 'reply', 'referrals');
  const { finance, assets, crm, desk } = prepare([input]);
  assert.equal(finance[0].secret, assets[0].secret);
  assert.notEqual(finance[0].secret, crm[0].secret);
  assert.deepEqual(finance[0].links[0].scopes, ['units']);
  assert.equal(assets[0].links[0].customerId, 'c');
  assert.ok(!JSON.stringify(finance).includes('requester'));
  assert.ok(!desk[0].links[0].scopes.includes('units'));
  delete input.links[0].customerId;
  assert.throws(() => prepare([input]));
});
for (const scope of ['reply', 'attachment', 'referrals']) {
  test('reject unbound ' + scope, () => {
    const x = pair();
    x.links[0].scopes = ['summary', scope];
    assert.throws(() => prepare([x]));
  });
}

test('multiple confirmed contacts disclose Desk identities only to Desk and reject duplicates', () => {
  const x = pair(),
    link = x.links[0];
  delete link.requesterId;
  delete link.requesterEmail;
  link.requesters = ['one', 'two'].map((contactId) => ({
    confirmed: true,
    contactId,
    requesterId: 'desk-' + contactId,
    requesterEmail: contactId + '@example.test',
  }));
  const { crm, desk } = prepare([x]);
  assert.deepEqual(crm[0].links[0].requesters, [
    { contactId: 'one', confirmed: true },
    { contactId: 'two', confirmed: true },
  ]);
  assert.deepEqual(desk[0].links[0].requesters, link.requesters);
  for (const bad of [
    { confirmed: false },
    { contactId: 'one' },
    { requesterId: 'desk-one' },
    { requesterEmail: 'ONE@example.test' },
  ]) {
    const dup = structuredClone(x);
    Object.assign(dup.links[0].requesters[1], bad);
    assert.throws(() => prepare([dup]));
  }
});

import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { approve, authorize, reserve } from './desk-approve.mjs';

function signed() {
  const source = { ...pair(), crmTerms: 'v2', deskTerms: 'v3' };
  const sides = ['crm', 'desk'];
  const owners = sides.map(() => generateKeyPairSync('ed25519'));
  const roster = {
    routes: [{pairId: 'pair', crmTenantId: 'one', deskTenantId: 'two', epoch: 1, enabled:true,
      identities:[{accountId:'a',requesterId:'person',requesterEmail:'user@example.test',
        reviewRef:'review1',active:true,sharedMailbox:false}]}],
    tenants: sides.map((side,i) => ({
      side, tenantId: source[side+'TenantId'], terms: source[side+'Terms'], entitled: true,
      validUntil: source.expiresAt, origin: source[side+'Origin'], seats: 1,
      activeActors: source.links[0][side+'Actors'].slice(),
      admins: [{actorId: 'owner'+i, principalId:'human'+i, role:'SUPER_ADMIN', active:true,
        publicKey: owners[i].publicKey.export({type:'spki', format:'pem'})}],
    })),
  };
  const sign = () => sides.map((side,i) => approve(source, side, 'owner'+i, owners[i].privateKey));
  return { source, roster, approvals: sign(), sign, owners };
}

for (const [label, alter] of Object.entries({
  'missing independent approval': x=>x.approvals.pop(),
  'self-approved across tenants': x=>x.roster.tenants[1].admins[0].principalId='human0',
  'reused key across owners': x=>{
    x.roster.tenants[1].admins[0].publicKey=x.roster.tenants[0].admins[0].publicKey;
    x.approvals[1]=approve(x.source,'desk','owner1',x.owners[0].privateKey);
  },
  'inactive admin': x=>x.roster.tenants[0].admins[0].active=false,
  'wrong role': x=>x.roster.tenants[1].admins[0].role='AGENT',
  'stale decision': x=>x.approvals[0]=approve(x.source,'crm','owner0',x.owners[0].privateKey,Date.now()-900001),
  'changed scope after signature': x=>x.source.links[0].scopes.push('service-case'),
  'shared inbox': x=>x.roster.routes[0].identities[0].sharedMailbox=true,
  'former buyer': x=>x.roster.routes[0].identities[0].active=false,
  'unverified personal alias': x=>x.roster.routes[0].identities=[],
  'ambiguous alias': x=>x.roster.routes[0].identities.push({...x.roster.routes[0].identities[0]}),
  'merge without stewardship': x=>{x.source.links[0].accountId='moved';x.approvals=x.sign();},
  'missing email': x=>{delete x.source.links[0].requesterEmail;x.approvals=x.sign();},
  'withdrawn seat': x=>x.roster.tenants[0].activeActors=[],
  'seat overage': x=>x.roster.tenants[1].activeActors.push('agent2'),
  'terms changed': x=>x.roster.tenants[1].terms='new',
  'suspended': x=>x.roster.tenants[0].entitled=false,
  'grant outlives entitlement': x=>x.roster.tenants[1].validUntil=new Date().toISOString(),
  'wrong destination': x=>{x.source.deskTenantId='third'; x.approvals=x.sign();},
  'pending replacement': x=>x.roster.routes[0].enabled=false,
  'unsigned asset destination': x=>{x.source.links[0].scopes.push('units');x.source.assetOrigin='https://other.test';x.source.links[0].customerId=x.roster.routes[0].identities[0].customerId='unit-owner';x.approvals=x.sign();},
})) test('authority refuses '+label,()=>{
  const fixture=signed();
  alter(fixture);
  assert.throws(()=>authorize([fixture.source],fixture.approvals,fixture.roster));
});

test('pairing CLI requires two signatures, records one issuance and binds rotation to reconciled history',t=>{
  const root=mkdtempSync(join(tmpdir(),'nexus-approval-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'epochs'));
  const {source,roster,owners,sign}=signed();
  const put=(file,data)=>{const path=join(root,file);writeFileSync(path,JSON.stringify(data));return path;};
  const inventory=put('inventory.json',[source]);
  put('roster.json',roster);
  function run(script,...args){
    return spawnSync(process.execPath,[join(import.meta.dirname,script),...args], {
      encoding:'utf8',env:{...process.env,NEXUS_DESK_AUTHORITY_ROOT:root},
    });
  }
  const signatures=['crm','desk'].map((side,i)=>{
    const key=join(root,side+'.pem'),sig=join(root,side+'.approval');
    writeFileSync(key,owners[i].privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
    assert.equal(run('desk-approve.mjs',inventory,'pair',side,'owner'+i,key,sig).status,0);
    return sig;
  });
  const bundle=join(root,'issued');
  assert.equal(run('desk-pair.mjs',inventory,bundle,signatures[0]).status,1);
  const result=run('desk-pair.mjs',inventory,bundle,...signatures);
  assert.equal(result.status,0,result.stderr);
  const get=(file)=>JSON.parse(readFileSync(join(bundle,file+'.json'),'utf8'))[0];
  assert.equal(get('crm').secret,get('desk').secret);
  assert.match(get('crm').rosterDigest,/^[a-f0-9]{64}$/);
  assert.equal(get('crm').rosterDigest,get('desk').rosterDigest);
  assert.equal(get('crm').rosterDigest,get('issued').rosterDigest);
  assert(!result.stdout.includes(get('crm').secret));
  assert.equal(run('desk-pair.mjs',inventory,join(root,'replayed'),...signatures).status,1);
  const route=roster.routes[0];
  source.epoch=route.epoch=2;
  put('roster.json',roster);
  assert.throws(()=>reserve(root,[source],sign()));
  route.reconciliationRef=source.reconciliationRef='review2';
  put('roster.json',roster);
  source.previousDigest='0'.repeat(64);
  assert.throws(()=>reserve(root,[source],sign()));
  source.previousDigest=get('issued').digest;
  assert.equal(reserve(root,[source],sign())[0].epoch,2);
  assert.notEqual(prepare([source]).crm[0].secret,get('crm').secret);
  assert.throws(()=>reserve(root,[source],sign()));
});

test('account merge and split require explicit review and retain historical aliases', t => {
  const root = mkdtempSync(join(tmpdir(), 'desk-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root,'epochs'));
  const { source, roster, sign } = signed();
  const route = roster.routes[0];
  const first = source.links[0];
  const { requesterId, requesterEmail, ...base } = first;
  const a = { confirmed:true, requesterId, requesterEmail, contactId:'one' };
  const b = { confirmed:true, requesterId:'other', requesterEmail:'other@example.test', contactId:'two' };
  const split = [{ ...base, requesters:[a] }, { ...base, accountId:'b', requesters:[b] }];
  const rotate = (links, epoch, previous) => {
    source.links = links;
    source.epoch = route.epoch = epoch;
    source.previousDigest = previous?.digest;
    source.reconciliationRef = route.reconciliationRef = 'review'+epoch;
    route.identities = links.flatMap(link => link.requesters.map(person => ({
      ...person, accountId:link.accountId, active:true, sharedMailbox:false, reviewRef:route.reconciliationRef,
    })));
    writeFileSync(join(root,'roster.json'),JSON.stringify(roster));
  };
  const issue = () => reserve(root,[source],sign())[0];
  rotate(split,1);
  const firstEpoch = issue();
  rotate([{ ...base, requesters:[a,b] }],2,firstEpoch);
  assert.throws(issue);
  source.identityMoves = [{ requesterId:'other', fromEpoch:1, fromAccountId:'b', fromContactId:'two',
    toAccountId:'a', toContactId:'two', reviewRef:'review2' }];
  const merged = issue();
  rotate(split,3,merged);
  assert.throws(issue);
  source.identityMoves = [{ requesterId:'other', fromEpoch:2, fromAccountId:'a', fromContactId:'two',
    toAccountId:'b', toContactId:'two', reviewRef:'review3' }];
  const restored = issue();
  assert.deepEqual(restored.aliases.filter(x=>x.requesterId==='other').map(x=>x.accountId),['b','a','b']);
  delete source.identityMoves;
  rotate([split[0]],4,restored);
  const removed = issue();
  b.requesterId = 'replacement';
  rotate(split,5,removed);
  assert.throws(issue);
});
