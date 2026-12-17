import { expect, it, vi } from 'vitest';
import { previewGraph } from '../engine/simulate.js';

const actor = { kind: 'user' as const, permissions: ['*'] };
const graph = {
  nodes: [
    { id: 'condition', type: 'CONDITION', config: { field: 'amount', operator: 'gt', value: 100 } },
    { id: 'send', type: 'WEBHOOK', config: { url: 'https://example.invalid/preview' } },
    { id: 'other', type: 'END' },
  ],
  edges: [
    { from: 'condition', to: 'send', condition: 'true' },
    { from: 'condition', to: 'other', condition: 'false' },
  ],
};
it('follows only the runtime-selected branch and performs no HTTP call', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch',fetch);
  try {
    const high = await previewGraph('tenant',actor,graph,{ amount: 150 });
    const low = await previewGraph('tenant',actor,graph,{ amount: 10 });
    expect(high.steps.map(s => s.nodeId)).toEqual(['condition','send']);
    expect(low.steps.map(s => s.nodeId)).toEqual(['condition','other']);
    expect(fetch).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it('identifies rejected, invalid and truncated actions explicitly', async () => {
  const denied = await previewGraph('tenant',{kind:'user'},graph,{ amount: 150 });
  expect(denied.reason).toContain('requires');
  const invalid = await previewGraph('tenant',actor,{nodes:[{id:'a',type:'ACTION'}],edges:[]},{});
  expect(invalid.reason).toContain('missing_url');
  const nodes = Array.from({length:101},(_,i)=>({id:String(i),type:'TRIGGER'}));
  const edges = nodes.slice(1).map((node,i)=>({from:String(i),to:node.id}));
  const long = await previewGraph('tenant',actor,{nodes,edges},{});
  expect(long.reason).toContain('Truncated');
});
