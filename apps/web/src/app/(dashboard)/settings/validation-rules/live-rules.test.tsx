import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import LiveRules from './live-rules';

const crm = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ apiClients: { crm } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: object) => unknown) => select({ tenantId:'t',hasPermission:()=>true }),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('submits conditional custom-field evidence with the production rule schema',async()=>{
  crm.get.mockResolvedValue([]);
  render(<QueryClientProvider client={new QueryClient()}><LiveRules/></QueryClientProvider>);
  await screen.findByText('No rules yet.');
  const change=(name:string,value:string)=>fireEvent.change(screen.getByLabelText(name),{target:{value}});
  change('When','status');
  change('Value','WON');
  change('Require','custom');
  change('Custom field key','decisionMaker');
  change('Message for the user','Add a decision maker');
  fireEvent.click(screen.getByText('Create and activate'));
  await waitFor(()=>expect(crm.post).toHaveBeenCalledWith('/validation-rules',expect.objectContaining({
    condition:{field:'status',op:'eq',value:'WON'},objectType:'deal',
    requirement:{field:'customFields.decisionMaker',rule:'required'},errorMessage:'Add a decision maker',
  })));
});
