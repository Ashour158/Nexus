import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import NewAccountPage from './page';

const { save, push } = vi.hoisted(() => ({ save: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/hooks/use-accounts', () => ({ useCreateAccount: () => ({ mutateAsync: save }) }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({
    tenantId:'test',userId: 'clg7f5w6d000008kzjd0d0nks', hasPermission: (p: string) => p === 'accounts:create',
  }),
}));

it('saves an individual customer without company-only values and opens its record', async () => {
  save.mockResolvedValue({ id: 'new-id' });
  const query=new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}});
  query.setQueryData(['effective-fields','test','account','en'],[{id:'r',name:'Region',fieldType:'text',required:true,apiKey:'region'}]);
  render(<QueryClientProvider client={query}><NewAccountPage /></QueryClientProvider>);
  fireEvent.change(screen.getByLabelText(/Region/),{target:{value:'North'}});
  fireEvent.change(screen.getByLabelText('Industry'), { target: { value: 'Healthcare' } });
  fireEvent.click(screen.getByLabelText('Individual'));
  expect(screen.queryByLabelText('Industry')).toBeNull();
  fireEvent.change(screen.getByLabelText(/Full name/), { target: { value: 'Test Customer' } });
  fireEvent.change(screen.getByLabelText(/Currency/), { target: { value: 'EGP' } });
  fireEvent.change(screen.getByLabelText('Relationship'), { target: { value: 'CUSTOMER' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save account' }));
  await waitFor(() => expect(push).toHaveBeenCalledWith('/accounts/new-id'));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    name: 'Test Customer', customFields:{region:'North'},accountKind: 'INDIVIDUAL', type: 'CUSTOMER', currency: 'EGP',
  }));
  expect(save.mock.calls[0][0]).not.toHaveProperty('industry');
});

it('restores an individual account and custom fields after signing back in', () => {
  const query = new QueryClient({defaultOptions:{queries:{staleTime:Infinity}}});
  query.setQueryData(['effective-fields','test','account','en'],[{id:'r',name:'Region',fieldType:'text',required:true,apiKey:'region'}]);
  const form = () => render(<QueryClientProvider client={query}><NewAccountPage /></QueryClientProvider>);
  const first = form();
  fireEvent.click(screen.getByLabelText('Individual'));
  fireEvent.change(screen.getByLabelText(/Full name/), { target: {value:'Nora Haddad'} });
  fireEvent.change(screen.getByLabelText(/Region/), { target: {value:'North'} });
  fireEvent.change(screen.getByLabelText(/Currency/), { target: {value:'EGP'} });
  window.dispatchEvent(new Event('nexus:session-expired'));
  first.unmount();
  form();
  expect(screen.getByLabelText(/Full name/)).toHaveValue('Nora Haddad');
  expect(screen.getByLabelText(/Currency/)).toHaveValue('EGP');
  expect(screen.getByLabelText(/Region/)).toHaveValue('North');
});
