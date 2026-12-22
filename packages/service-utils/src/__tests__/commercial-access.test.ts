import { describe, expect, it, vi } from 'vitest';
import { commercialGuard, commercialServices, parseCommercialPolicy } from '../commercial-access.js';

const policy = parseCommercialPolicy(JSON.stringify({
  tenants: ['workspace-a', 'workspace-b'],
  plans: { sales: ['crm-service'], bundle: commercialServices },
}));

describe('operator-managed Nexus service grants', () => {
  it('does not touch unselected workspaces, unrelated services or the disabled rollout', async () => {
    const load = vi.fn();
    await commercialGuard(null, load)('workspace-a', 'crm-service');
    await commercialGuard(policy, load)('legacy', 'crm-service');
    await commercialGuard(policy, load)('workspace-a', 'billing-service');
    expect(load).not.toHaveBeenCalled();
  });

  it('uses the verified tenant plan independently across workspaces', async () => {
    const load = vi.fn(async (tenant: string) => ({enabled: true, plan: tenant === 'workspace-a' ? 'sales' : 'bundle'}));
    const check = commercialGuard(policy, load);
    for (const service of commercialServices) {
      await check('workspace-b', service);
      if (service !== 'crm-service') {
        await expect(check('workspace-a', service)).rejects.toMatchObject({statusCode: 403});
      }
    }
    await check('workspace-a', 'crm-service', '/api/v1/deals');
    await expect(check('workspace-a', 'crm-service', '/api/v1/ai/models/retrain')).rejects.toMatchObject({statusCode: 403});
  });

  it('coalesces simultaneous lookups but picks up subsequent suspension or downgrade', async () => {
    const load = vi.fn().mockResolvedValueOnce({enabled:true, plan:'bundle'})
      .mockResolvedValueOnce({enabled:false, plan:'bundle'}).mockResolvedValueOnce({enabled:true, plan:'sales'});
    const check = commercialGuard(policy, load);
    await Promise.all([check('workspace-a','finance-service'), check('workspace-a','crm-service')]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(check('workspace-a','finance-service')).rejects.toMatchObject({statusCode:403});
    await expect(check('workspace-a','finance-service')).rejects.toMatchObject({statusCode:403});
  });

  it('denies unmapped or absent plans and surfaces lookup outages as retryable', async () => {
    const check = commercialGuard(policy, vi.fn().mockResolvedValueOnce(null)
      .mockResolvedValueOnce({enabled:true, plan:'not-enrolled'}).mockRejectedValueOnce(new Error('offline')));
    for (const statusCode of [403,403,503]) {
      await expect(check('workspace-a','workflow-service')).rejects.toMatchObject({statusCode});
    }
  });

  it('applies an explicit all-tenant rollout and rejects ambiguous configurations', async () => {
    const all = parseCommercialPolicy('{"tenants":["*"],"plans":{"limited":[]}}');
    await expect(commercialGuard(all, async () => ({enabled:true,plan:'limited'}))('any','finance-service'))
      .rejects.toMatchObject({statusCode:403});
    for (const invalid of ['{}', '{','{"tenants":["*","t"],"plans":{"x":[]}}','{"tenants":["t"],"plans":{"x":["unknown"]}}']) {
      expect(() => parseCommercialPolicy(invalid)).toThrow('Invalid NEXUS_COMMERCIAL_POLICY_JSON');
    }
  });
});
