import {expect,it,vi} from 'vitest';
import {render,screen,cleanup} from '@testing-library/react';
import { DealDuplicateWarning } from './deal-duplicate-warning';
import { formatCurrency } from '@/lib/format';

vi.mock('@/stores/auth.store',()=>({useAuthStore:(selector: (state:unknown)=>unknown)=>
  selector({accessToken:'token',tenantId:'tenant',userId:'u',hasPermission:()=>true})}));

it('renders readable duplicates with the standard currency formatter and clears stale matches',async()=>{
  const request=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({data:{matches:[
    {recordId:'a',display:{name:'Renewal',amount:'12000.125',currency:'KWD',stage:'Negotiation'}},
    {recordId:'b',display:{name:'Other'}},
  ]}}));
  try {
    const view=render(<DealDuplicateWarning name="Renewal" accountId="company" />);
    const link=await screen.findByRole('link',{name:'Renewal'},{timeout:3000});
    expect(link.getAttribute('href')).toBe('/deals/a');
    expect(screen.getByRole('status').textContent).toContain(formatCurrency('12000.125','KWD')+' · Negotiation');
    expect(screen.getByRole('link',{name:'Other'}).parentElement?.textContent).toBe('Other');
    expect(request.mock.calls[0]?.[1]?.method).toBe('POST');
    view.rerender(<DealDuplicateWarning name="" />);
    expect(screen.queryByRole('link')).toBeNull();
  } finally {cleanup();request.mockRestore();}
});
