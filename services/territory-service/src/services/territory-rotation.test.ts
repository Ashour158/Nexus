import { describe, expect, it, vi } from 'vitest';
import { createTerritoriesService } from './territories.service.js';

function setup() {
  const row = { id: 'north', tenantId: 't', ownerIds: ['a', 'b', 'a'], rules: [], isDefault: true, priority: 1 };
  let last = -1;
  const upsert = vi.fn(async () => ({ lastIndex: ++last }));
  const rule = vi.fn(async () => []);
  const service = createTerritoriesService({
    territory: { findMany: async () => [row] },
    assignmentRule: { findMany: rule },
    roundRobinState: { findUnique: async () => last < 0 ? null : {lastIndex:last}, upsert },
    leadRoutingLog: { create: async () => ({}) },
  } as never, {publish: async () => undefined} as never);
  return { service, upsert, rule };
}

describe('territory ownership', () => {
  it('reserves a shared atomic slot on assignment, never when previewing', async () => {
    const {service, upsert, rule} = setup();
    expect((await service.resolveTerritory('t', 'lead', {})).ownerId).toBe('a');
    expect(upsert).not.toHaveBeenCalled();
    expect((await service.assign('t', 'lead', {})).ownerId).toBe('a');
    expect((await service.testAssignment('t', {}))?.assignedOwnerId).toBe('b');
    expect((await service.resolveTerritory('t', 'lead', {})).ownerId).toBe('b');
    expect((await service.assignAccount('t','account', {}))?.assignedOwnerId).toBe('b');
    expect((await service.assign('t', 'deal', {})).ownerId).toBe('a');
    expect(upsert).toHaveBeenCalledTimes(3);
    expect(upsert).toHaveBeenCalledWith({
      where:{tenantId_territoryId:{tenantId:'t',territoryId:'north'}},
      create:{tenantId:'t',territoryId:'north',lastIndex:0},
      update:{lastIndex:{increment:1}},
    });
    expect(rule).toHaveBeenCalledWith(expect.objectContaining({
      where: {tenantId:'t',isActive:true,territory:{tenantId:'t',isActive:true}},
      orderBy: [{priority:'desc'}, {id:'asc'}],
    }));
  });
});
