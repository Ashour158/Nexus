import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Activity, Deal } from '@nexus/shared-types';
import { describe, expect, it, vi } from 'vitest';
import { DealRegister } from './deal-register';
import { closeLabel, matchesCloseDate, nextSteps, sortDeals } from './register-data';

const move = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { accounts: {
  get: async () => ({ ownerId: 'Sam', name: 'North' }),
} } }));
vi.mock('@/hooks/use-deals', () => ({
  useDeleteDeal: () => ({}),
  useQuickUpdateDeal: () => ({ mutate: save }),
  useMoveDeal: () => ({ mutate: move, mutateAsync: move }),
}));
vi.mock('./use-deal-context', () => ({ useDealContext: () => ({
  accounts: new Map([['a', 'North']]), steps: new Map(), scheduled: new Map()
}) }));
vi.mock('@/hooks/use-pipelines', () => ({ useStages: () => ({ data: [{ id: 'one', name: 'Discovery', order: 1 }, { id: 'lost', name: 'Lost', order: 2, isLost: true }] }) }));

const deals = [
  { id: '1', name: 'Renewal', accountId: 'a', stageId: 'one', amount: '200', currency: 'EGP', status: 'OPEN', version: 3, expectedCloseDate: '2026-12-18T00:00:00Z' },
  { id: '2', name: 'Upgrade', stageId: 'one', amount: '90', currency: 'EGP', status: 'OPEN', version: 1, expectedCloseDate: null },
] as Deal[];

function register(editable = true, rows = deals) {
  return render(<QueryClientProvider client={new QueryClient()}><DealRegister deals={rows} owners={[]} visible={['account', 'amount', 'stage', 'expectedCloseDate']}
    editable={editable} sortBy="updatedAt" ascending={false} sort={vi.fn()} showStatus={false}
    page={1} setPage={vi.fn()} total={2} pageSize={25} compact={false} setCompact={vi.fn()} /></QueryClientProvider>);
}

describe('deal register', () => {
  it('requires confirmation before reopening a closed deal', async () => {
    const user = userEvent.setup();
    move.mockClear();
    register(true, [{ ...deals[0]!, status: 'LOST', stageId: 'lost' }]);
    await user.selectOptions(screen.getByLabelText('Stage for Renewal'), 'one');
    expect(move).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reopen deal' }));
    expect(move).toHaveBeenCalledWith({ id: '1', stageId: 'one', loss: undefined });
    move.mockClear();
  });

  it('keeps selection when returning from a comparison, and clears it on demand', async () => {
    const user = userEvent.setup();
    register();
    await user.click(screen.getByLabelText('Select Renewal'));
    expect(screen.getByLabelText('Select all deals on this page')).toBePartiallyChecked();
    expect(screen.queryByText('Compare')).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Select Upgrade'));
    await user.click(screen.getByText('Compare'));
    expect(screen.getByRole('table', { name: 'Deal comparison' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Renewal' })).toHaveAttribute('href', '/deals/1');
    await user.click(screen.getByText('Back to deals'));
    expect(screen.getByLabelText('Select all deals on this page')).toBeChecked();
    await user.click(screen.getByLabelText('Clear selection'));
    expect(screen.getByLabelText('Select Renewal')).not.toBeChecked();
  });

  it('shows all matching deals in dashboard totals while rendering only the current page', () => {
    render(<QueryClientProvider client={new QueryClient()}><DealRegister deals={deals.slice(0, 1)} allMatches={deals} owners={[]} visible={['amount']}
      editable={false} sortBy="amount" ascending={false} sort={vi.fn()} showStatus={false}
      page={1} setPage={vi.fn()} total={2} pageSize={1} compact={false} setCompact={vi.fn()} /></QueryClientProvider>);
    expect(screen.getByText(/1 of 2 deals.*290.*across all pages/)).toBeInTheDocument();
    expect(screen.queryByText('Upgrade')).not.toBeInTheDocument();
  });

  it('allows keyboard editing, ignores cancellation and includes the concurrency version', async () => {
    const user = userEvent.setup();
    register();
    await user.click(screen.getByLabelText('Value for Renewal'));
    await user.clear(screen.getByRole('spinbutton'));
    await user.keyboard('250{Escape}');
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText('Value for Renewal'));
    await user.clear(screen.getByRole('spinbutton'));
    await user.keyboard('400{Enter}');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ id: '1', data: { amount: 400, version: 3 } });
  });

  it('prompts before losing one or several deals and sends the stated reason', async () => {
    const user = userEvent.setup();
    register();
    await user.selectOptions(screen.getByLabelText('Stage for Renewal'), 'lost');
    expect(move).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(move).not.toHaveBeenCalled();
    await user.selectOptions(screen.getByLabelText('Stage for Renewal'), 'lost');
    await user.type(screen.getByLabelText('Loss reason'), 'Budget');
    await user.click(screen.getByRole('button', { name: 'Mark lost' }));
    expect(move).toHaveBeenCalledWith({ id: '1', stageId: 'lost', loss: { reason: 'Budget' } });
    await user.click(screen.getByLabelText('Select all deals on this page'));
    await user.selectOptions(screen.getByLabelText('Move selected deals'), 'lost');
    await user.type(screen.getByLabelText('Loss reason'), 'Timing');
    await user.type(screen.getByLabelText('Details (optional)'), 'Next year');
    await user.click(screen.getByRole('button', { name: 'Mark lost' }));
    expect(move).toHaveBeenCalledTimes(3);
    expect(move).toHaveBeenLastCalledWith({ id: '2', stageId: 'lost', loss: { reason: 'Timing', detail: 'Next year' } });
  });

  it('uses the same links and values in read-only mode without editing controls', () => {
    register(false);
    expect(screen.getByRole('link', { name: 'North' })).toHaveAttribute('href', '/deals/1');
    expect(screen.queryByLabelText('Value for Renewal')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('includes both boundaries and keeps missing close dates distinct from overdue dates', () => {
    expect(matchesCloseDate(deals[0]!, '2026-12-18', '2026-12-18', false)).toBe(true);
    expect(matchesCloseDate(deals[1]!, '', '2026-12-18', false)).toBe(false);
    expect(matchesCloseDate(deals[1]!, '', '', true)).toBe(true);
    expect(matchesCloseDate(deals[0]!, '', '', true)).toBe(false);
    expect(closeLabel('2026-12-18T00:00:00Z', true, '2026-12-19').late).toBe(1);
    expect(closeLabel('2026-12-18T00:00:00Z', false, '2026-12-19').late).toBe(0);
    expect(sortDeals(deals, 'amount', true).map(d => d.id)).toEqual(['2', '1']);
    expect(sortDeals(deals, 'expectedCloseDate', false).map(d => d.id)).toEqual(['1', '2']);
  });

  it('takes the earliest scheduled open activity, ignoring completed and cancelled work', () => {
    const activities = [
      { dealId: '1', subject: 'Renew', status: 'PLANNED', dueDate: '2026-12-22' },
      { dealId: '1', subject: 'Call', status: 'IN_PROGRESS', dueDate: '2026-12-17' },
      { dealId: '1', subject: 'Quote', status: 'COMPLETED', dueDate: '2026-12-15' },
      { dealId: '2', subject: 'Meet', status: 'CANCELLED' },
    ] as Activity[];
    const steps = nextSteps(activities);
    expect(steps.get('1')?.subject).toBe('Call');
    expect(steps.has('2')).toBe(false);
  });
});

it('only sends an owner change from the register after handoff review', async () => {
  const user = userEvent.setup();
  save.mockClear();
  const owners = ['Sam', 'Pat'].map(id => ({ id, firstName: id, lastName: 'East', email: '', isActive: true }));
  render(<QueryClientProvider client={new QueryClient()}>
    <DealRegister deals={[{ ...deals[0]!, ownerId: 'Sam' }]} owners={owners} visible={['owner']}
      editable sortBy="updatedAt" ascending={false} sort={vi.fn()} showStatus={false}
      page={1} setPage={vi.fn()} total={1} pageSize={25} compact={false} setCompact={vi.fn()} />
  </QueryClientProvider>);
  const picker = screen.getByLabelText(/Owner for Renewal/);
  await user.selectOptions(picker, 'Sam');
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.selectOptions(picker, 'Pat');
  expect(save).not.toHaveBeenCalled();
  await screen.findByText(/does not grant account access/);
  await user.click(screen.getByRole('button', { name: 'Transfer deal only' }));
  expect(save).toHaveBeenCalledWith({ id: '1', data: { ownerId: 'Pat', version: 3 } });
});
