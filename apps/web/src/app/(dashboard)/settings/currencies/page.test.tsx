import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import Currencies from './page';

const finance = vi.hoisted(() => ({get:vi.fn(), patch:vi.fn(), post:vi.fn()}));
vi.mock('@/lib/api-client',()=>({apiClients:{finance}}));
vi.mock('@/lib/toast',()=>({notify:{success:vi.fn()}}));
vi.mock('@/stores/auth.store',()=>({useAuthStore:(select:(s:unknown)=>unknown)=>select({tenantId:'tenant',hasPermission:()=>true})}));
afterEach(()=>{cleanup();vi.resetAllMocks();});
function mount(){
  render(<QueryClientProvider client={new QueryClient()}><Currencies /></QueryClientProvider>);
}
it('distinguishes unavailable settings from first setup and verifies the first base',async()=>{
  let rows:object[]=[];
  finance.get.mockRejectedValueOnce(new Error()).mockImplementation(async path=>path==='/currencies'?rows:[]);
  finance.post.mockImplementation(async (_,input)=>{const result={id:'kw',...input}; rows=[result];return result;});
  mount();
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load currencies');
  expect(screen.queryByText('Set first base currency')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  fireEvent.change(await screen.findByRole('combobox'),{target:{value:'KWD'}});
  fireEvent.click(screen.getByText('Set first base currency'));
  await waitFor(()=>expect(finance.post).toHaveBeenCalledWith('/currencies',expect.objectContaining({initialBaseOnly:true,isBase:true,code:'KWD',decimalPlaces:3})));
  expect(await screen.findByText(/Active reporting currency.*KWD/)).toBeTruthy();
});
it('holds the last verified base on a failed change and requires reconciliation',async()=>{
  finance.get.mockImplementation(async path=>path==='/currencies'?
    [{id:'eg',code:'EGP',isActive:true,isBase:true},{id:'kw',code:'KWD',isActive:true,isBase:false}]:[]);
  finance.patch.mockRejectedValue(new Error('Interrupted'));
  mount();
  fireEvent.click(await screen.findByText('Set base'));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not confirm');
  expect(finance.patch).toHaveBeenCalledWith('/currencies/kw',{isBase:true,expectedBase:'EGP'});
  expect(screen.getByText(/Active reporting currency.*EGP/)).toBeTruthy();
  expect((screen.getByText('Set base') as HTMLButtonElement).disabled).toBe(true);
});
