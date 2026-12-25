import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DealForm } from './deal-form';

const options = vi.hoisted(() => ({ ready: false }));
vi.mock('@/hooks/use-pipelines', () => ({
  usePipelines: () => options.ready ? { data: [{ id: 'sales', name: 'Sales' }, { id: 'renewals', name: 'Renewals' }] } : { isLoading: true },
  useStages: (pipeline: string) => options.ready ? { data: pipeline === 'sales'
    ? [{ id: 'proposal', name: 'Proposal' }, { id: 'closing', name: 'Closing' }]
    : [{ id: 'renew', name: 'Renew' }] } : { isLoading: true },
}));
vi.mock('@/hooks/use-deals', () => ({ useCreateDeal: () => ({}), useUpdateDeal: () => ({}) }));
vi.mock('@/hooks/use-accounts', () => ({ useAccounts: () => ({}) }));
vi.mock('@/hooks/use-contacts', () => ({ useContacts: () => ({}) }));
vi.mock('@/hooks/use-users', () => ({ useUsers: () => ({}) }));
vi.mock('@/hooks/use-terms', () => ({ useDealTerms: () => ({ singular: 'Deal' }) }));
vi.mock('@/hooks/use-profile', () => ({ useProfile: () => ({}) }));
vi.mock('@/components/crm/record-fields', () => ({ RecordFields: () => null }));
vi.mock('@/components/deals/QuickCreateContact', () => ({ QuickCreateContact: () => null }));

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it('shows the interrupted deal stage after delayed options arrive and clears only on a new pipeline', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { blocked: [] } }) }));
  options.ready = true;
  const first = render(<DealForm mode="create" />);
  const pipeline = () => screen.getByLabelText(/^Pipeline/);
  const stage = () => screen.getByLabelText(/^Stage/);
  fireEvent.change(pipeline(), { target: { value: 'sales' } });
  fireEvent.change(stage(), { target: { value: 'proposal' } });
  window.dispatchEvent(new Event('nexus:session-expired'));
  first.unmount();

  options.ready = false;
  const resumed = render(<DealForm mode="create" />);
  await act(async () => { await Promise.resolve(); });
  expect(stage()).toBeDisabled();
  options.ready = true;
  resumed.rerender(<DealForm mode="create" />);
  expect(pipeline()).toHaveValue('sales');
  expect(stage()).toHaveValue('proposal');
  fireEvent.change(stage(), { target: { value: 'closing' } });
  resumed.rerender(<DealForm mode="create" />);
  expect(stage()).toHaveValue('closing');
  fireEvent.change(pipeline(), { target: { value: 'renewals' } });
  expect(stage()).toHaveValue('');
}, 30_000);
