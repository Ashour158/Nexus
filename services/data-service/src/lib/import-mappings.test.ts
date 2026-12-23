import { describe, expect, it } from 'vitest';
import { getModuleConfig, validateRow } from './import-modules.js';

describe('CRM mappings', () => {
  it('rejects unknown currency codes and retains company profile fields', () => {
    const accounts = getModuleConfig('accounts');
    expect(validateRow(accounts,{name:'Pilot',currency:'ZZZ'}).ok).toBe(false);
    expect(validateRow(accounts,{name:'Pilot',currency:'kwd',email:'pilot@example.test',annualRevenue:'10'}))
      .toEqual({ok:true,value:{name:'Pilot',currency:'KWD',email:'pilot@example.test',annualRevenue:10}});
  });
  it('maps a lead field without importing grants or arbitrary nested keys', () => {
    const leads = getModuleConfig('leads');
    const row = {firstName:'QA',lastName:'Test'};
    expect(validateRow(leads,{...row,'customFields.region':'West'}))
      .toEqual({ok:true,value:{...row,customFields:{region:'West'}}});
    for(const key of ['ownerId','customFields.__proto__','customFields.constructor','customFields.nested.key']) {
      expect(validateRow(leads,{...row,[key]:'x'}).ok).toBe(false);
    }
  });
});
