import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DealEditPage from '@/app/(dashboard)/deals/[id]/edit/page';

const source = vi.hoisted(() => ({
  deal: { name: 'Renewal', version: 4, id: 'deal', status: 'OPEN', stageId: 'start', ownerId: 'rep', pipelineId: 'pipeline',
    amount: '12.345', forecastCategory: 'PIPELINE', currency: 'KWD', customFields: { keep: 'existing' },
    meddicicData: { economicBuyer: { identified: false, notes: 'Account owner' } } },
  mutate: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'deal' }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({ data: { data: [{ id: 'rep', firstName: 'Ivy' }, { id: 'new', firstName: 'Sam' }] } }) }));
vi.mock('@/hooks/use-pipelines', () => ({
  usePipelines: () => ({ data: [{ id: 'pipeline', name: 'Commercial' }] }),
  useStages: () => ({ data: [
    { id: 'start', name: 'Start' },
    { id: 'target', name: 'Proposal', requiredFields: ['meddicicData.economicBuyer.name', 'customFields.decisionProcess'] },
  ] }),
}));
vi.mock('@/hooks/use-deals', () => ({
  useDeal: () => ({ data: { ...source.deal } }), useUpdateDeal: () => ({ mutate: source.mutate }),
}));
vi.mock('@/stores/auth.store', () => ({ useAuthStore: (select: (s:unknown)=>unknown) => select({tenantId:'tenant',userId:'rep',hasPermission:()=>true}) }));

afterEach(cleanup);

it('previews required evidence, preserves unsaved changes and sends the original revision', async () => {
  const client = new QueryClient({defaultOptions:{queries:{staleTime: Infinity}}});
  client.setQueryData(['effective-fields','tenant','deal','en'],[]);
  const { rerender } = render(<DealEditPage />, {wrapper:({children})=><QueryClientProvider client={client}>{children}</QueryClientProvider>});
  fireEvent.change(await screen.findByLabelText('Stage'), { target: { value: 'target' } });
  expect(screen.getByRole('link', { name: 'Economic Buyer name' })).toHaveAttribute('href', '#evidence-meddicicData.economicBuyer.name');
  expect(screen.getByText(/Only a pipeline administrator/)).toBeVisible();
  fireEvent.change(screen.getByLabelText('Amount'), { target: {value:'13.456'} });
  fireEvent.change(screen.getByDisplayValue('Renewal'), { target: { value: 'Updated renewal' } });
  fireEvent.change(screen.getByLabelText('Economic Buyer name'), { target: { value: 'Amina' } });
  source.deal.version++;
  rerender(<DealEditPage />);
  expect(screen.getByLabelText('Economic Buyer name')).toHaveValue('Amina');
  fireEvent.change(screen.getByLabelText('Decision Process'), { target: { value: 'Procurement meeting' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  expect(source.mutate).toHaveBeenCalledWith({ id: 'deal', data: expect.objectContaining({
    stageId: 'target', name: 'Updated renewal', version: 4, amount: 13.456,
    customFields: { keep: 'existing', decisionProcess: 'Procurement meeting' },
    meddicicData: { economicBuyer: { name: 'Amina', identified: true, notes: 'Account owner' } },
  }) }, expect.any(Object));
});

it('reviews a full-page owner change before saving the deal', async () => {
  source.mutate.mockClear();
  const client = new QueryClient({defaultOptions:{queries:{staleTime: Infinity}}});
  client.setQueryData(['effective-fields','tenant','deal','en'],[]);
  render(<QueryClientProvider client={client}><DealEditPage /></QueryClientProvider>);
  fireEvent.change(await screen.findByDisplayValue(/^Ivy · /), {target:{value:'new'}});
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  expect(source.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Transfer deal only' }));
  expect(source.mutate.mock.calls[0]?.[0].data.ownerId).toBe('new');
});

it('checks the renamed deal against other records while excluding itself', async () => {
  const client = new QueryClient({defaultOptions:{queries:{staleTime: Infinity}}});
  client.setQueryData(['effective-fields','tenant','deal','en'],[]);
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({data:{matches:[{recordId:'other',display:{name:'Extension'}}]}}));
  try {
    render(<QueryClientProvider client={client}><DealEditPage /></QueryClientProvider>);
    fireEvent.change(await screen.findByDisplayValue('Renewal'), {target:{value:'Extension'}});
    const link = await screen.findByRole('link', {name:'Extension'}, {timeout:3000});
    expect(link.getAttribute('href')).toBe('/deals/other');
    const check = request.mock.calls.find(([url]) => url === '/api/crm/duplicates/check');
    expect(JSON.parse(String(check?.[1]?.body))).toMatchObject({
      module:'deal', recordData:{id:'deal', name:'Extension', currency:'KWD', stageId:'start'},
    });
  } finally {
    request.mockRestore();
  }
});
