import { describe, expect, it } from 'vitest';
import { committedReferences, createdReference, recordSources } from '../record-reference.js';

const user = { tenantId: 'org', sub: 'owner' };
const success = { success: true, data: { id: 'one', tenantId: 'org', quoteNumber: 'Q-7', name: 'private' } };
describe('filing reference boundaries', () => {
  it('registers only verified linked conversion results without private attributes', () => {
    const data = {
      leadId: 'lead-a', lead: { id: 'lead-a', tenantId: 'org' },
      accountId: 'account-a', account: { id: 'account-a', code: 'ERP-1', name: 'private' },
      contactId: 'contact-a', contact: { id: 'contact-a', email: 'private@example.test' },
    };
    const convert = (changes = {}, status = 200) => committedReferences('crm-service', status,
      '/api/v1/leads/lead-a/convert', user, { success: true, data: { ...data, ...changes } });
    expect(convert().map(row => row.entityType)).toEqual(['LEAD', 'ACCOUNT', 'CONTACT']);
    const withDeal = convert({ deal: { id: 'deal-a' }, dealId: 'deal-a' });
    expect(withDeal).toHaveLength(4);
    expect(withDeal[1]).toMatchObject({ entityType: 'ACCOUNT', sourceCode: 'ERP-1', entityId: 'account-a' });
    expect(withDeal[3]).toMatchObject({ entityType: 'DEAL', entityId: 'deal-a' });
    expect(JSON.stringify(withDeal)).not.toContain('private');
    expect(convert({ leadId: 'another' })).toEqual([]);
    expect(convert({ account: { id: 'account-a', tenantId: 'other' } })).toEqual([]);
    expect(convert({ contactId: 'other' })).toEqual([]);
    expect(convert({ deal: { id: 'd', deletedAt: 'archived' }, dealId: 'd' })).toEqual([]);
    expect(convert({}, 202)).toEqual([]);
  });
  it('maps company aliases and new deal actions to their canonical record types', () => {
    const create = (path: string) => committedReferences('crm-service', 201, '/api/v1/' + path, user, success);
    expect(create('companies')).toMatchObject([{ entityType: 'ACCOUNT', entityId: 'one' }]);
    expect(create('deals/original/clone')).toMatchObject([{ entityType: 'DEAL', entityId: 'one' }]);
    expect(create('deals/original/convert-to-renewal')).toMatchObject([{ entityType: 'DEAL', entityId: 'one' }]);
    expect(create('deals/one/clone')).toEqual([]);
  });
  it('sends the source number without private record attributes', () => {
    expect(createdReference('finance-service', '/api/v1/quotes', user, success)).toEqual({
      tenantId: 'org',
      actorId: 'owner',
      entityType: 'QUOTE',
      entityId: 'one',
      sourceCode: 'Q-7',
    });
  });
  it('files the nested CPQ quote and rejects mismatched tenants', () => {
    const payload = { success: true, data: { quote: success.data, pricing: { id: 'other' } } };
    const read = () => createdReference('finance-service', '/api/v1/quotes', user, payload);
    expect(read()).toMatchObject({ entityId: 'one', sourceCode: 'Q-7' });
    payload.data.quote = { ...success.data, tenantId: 'another' };
    expect(read()).toBeUndefined();
  });
  it('covers each mapped collection and excludes actions, mismatched tenants and unsuccessful responses', () => {
    for (const [service, map] of recordSources)
      for (const [collection, [type]] of Object.entries(map)) {
        const path = (service === 'billing-service' ? '/api/v1/billing/' : '/api/v1/') + collection;
        expect(createdReference(service, path, user, success)?.entityType).toBe(type);
        expect(createdReference(service, path + '/one/approve', user, success)).toBeUndefined();
        expect(createdReference(service, path, { ...user, tenantId: 'elsewhere' }, success)).toBeUndefined();
        expect(createdReference(service, path, user, { ...success, success: false })).toBeUndefined();
        expect(createdReference(service, path, undefined, success)).toBeUndefined();
      }
  });
});

it('files converted documents without misidentifying the RFQ, quote or transition',()=>{
  const read=(path:string,data:Record<string,unknown>)=>createdReference('finance-service',path,user,{success:true,data});
  const path='/api/v1/rfqs/request-1/convert';
  const converted={rfqId:'request-1',quoteId:'quote-1',id:'ledger'};
  expect(read(path,converted)).toMatchObject({entityType:'QUOTE',entityId:'quote-1'});
  expect(read(path,{...converted,tenantId:'foreign'})).toBeUndefined();
  expect(read(path,{...converted,rfqId:'other'})).toBeUndefined();
  expect(read(path,{id:'ledger'})).toBeUndefined();
  expect(read('/api/v1/quotes/quote-1/convert-order',{id:'order-1',orderNumber:'SO-1'}))
    .toMatchObject({entityType:'ORDER',entityId:'order-1',sourceCode:'SO-1'});
  expect(read('/api/v1/rfqs',{id:'request-1',rfqNumber:'R-001'}))
    .toMatchObject({entityType:'RFQ',entityId:'request-1',sourceCode:'R-001'});
});

it('files invoice payments without treating the invoice ID as the payment',()=>{
  const logged=createdReference('finance-service','/api/v1/invoices/bill-1/payments',user,success);
  expect(logged).toMatchObject({entityType:'PAYMENT',entityId:'one'});
  expect(createdReference('finance-service','/api/v1/invoices/bill-1/payments/refund',user,success)).toBeUndefined();
});
