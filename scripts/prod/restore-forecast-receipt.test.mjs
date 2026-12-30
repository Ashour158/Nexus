import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verify, marker, restore } from './restore-forecast-receipt.mjs';

const dump = [
 'baseOffset: 2 lastOffset: 2 count: 1 producerId: 10 producerEpoch: 1 isTransactional: true isControl: false',
 'baseOffset: 3 lastOffset: 3 count: 1 producerId: 10 producerEpoch: 1 isTransactional: true isControl: true',
 '| offset: 3 endTxnMarker: COMMIT',
].join('\n');
const failure = 'Missing FX. Replay after rates are available.';
const message = (offset, id, errorMessage, prior) => ({
  offset: String(offset), key: Buffer.from('a'),
  headers: { originalTopic: 'nexus.crm.deals', errorMessage,
    originalPartition: '0', originalOffset: id,
    ...(prior != null ? { priorDlqOffset: String(prior) } : {}) },
  value: Buffer.from(JSON.stringify({ eventId: id, tenantId: 'T', type: 'deal.updated',
    payload: { dealVersion: 4, dealId: 'D', ownerId: 'O' } })),
});
const entry = () => ({
  data: [message(0, '1', failure), message(1, '2', 'denied'), message(2, '2', 'denied', 1)],
  transaction: marker(dump),
  normalize: () => ({ tenantId: 'T', dealId: 'D', sourceVersion: 4 }),
  read: async () => ({ tenantId: 'T', dealId: 'D', sourceVersion: 5 }),
});
test('confirms the committed transaction and keeps the unrelated copy unread', async () => {
  const result = await verify(entry());
  assert.equal(result.offset, '2');
  assert.equal(result.preserved, 1);
  assert.equal(result.covered, 1);
});
test('rejects aborted or mismatched producer evidence', () => {
  assert.throws(() => marker(dump.replace('COMMIT', 'ABORT')));
  assert.throws(() => marker(dump.replace('10', '11')));
  assert.throws(() => marker(dump.replace('offset: 3', 'offset: 8')));
});
test('rejects mismatched or missing copies and unaccounted gaps', async () => {
  for (const change of [
    a => { a.data.pop(); },
    a => { a.data[2].headers.priorDlqOffset = ''; },
    a => { a.data[1].offset = '0'; },
    a => { a.data.shift(); },
    a => { a.data[2].value = Buffer.from('unrelated'); },
    a => { a.data[2].headers.originalPartition = '5'; },
    a => { a.data[2].headers.priorDlqOffset = '0'; },
    a => { a.data.push(message(3,'4','late')); },
    a => { a.data[0].headers.errorMessage = 'unknown'; },
  ]) {
    const a = entry(); change(a);
    await assert.rejects(verify(a));
  }
});
test('requires the same workspace, a current forecast and a complete pending amount', async () => {
  for (const row of [null, {tenantId:'X'}, {dealId:'wrong'}, {sourceVersion:3},
    {pendingCurrency:'EGP',pendingAmount:null}]) {
    const a=entry();
    const orig=await a.read();
    a.read=async()=>row && { ...orig, ...row };
    await assert.rejects(verify(a));
  }
});
test('a preview, stale digest or active group cannot move a position', async () => {
  const proof=await verify(entry());
  const calls=[];
  const before={cursor:'-1',active:false,low:'0',high:'4'};
  const write=async v=>calls.push(v);
  await restore(proof,undefined,async()=>before,write);
  await assert.rejects(restore(proof,'wrong',async()=>before,write));
  for(const mismatch of [{active:true},{cursor:'1'},{low:'1'},{high:'3'}])
    await assert.rejects(restore(proof,proof.receipt,async()=>({...before,...mismatch}),write));
  assert.deepEqual(calls,[]);
  await restore(proof,proof.receipt,async()=>({...before,cursor:calls.length?'2':'-1'}),write);
  assert.deepEqual(calls,['2']);
});
