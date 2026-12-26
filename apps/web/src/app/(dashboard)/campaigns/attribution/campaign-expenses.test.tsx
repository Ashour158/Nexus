import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth.store';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import type { CampaignAttribution } from '@/hooks/use-marketing';
import { CampaignExpenses } from './campaign-expenses';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { campaigns: { post } } }));
const entry = { reference:'Event 8', currency:'KWD', amount:'2.001', incurredOn:'2025-02-18' };
const campaign: CampaignAttribution = {
  campaignId:'summer',campaignName:'Summer',members:1,convertedMembers:1,conversionRate:100,deals:1,
  averageDeal:4.002,revenue:4.002,currency:'KWD',byCurrency:{ KWD:'4.002' },attributedDeals:[],
  returns:[{currency:'KWD',cost:'2.001',net:'2.001',credited:'4.002',roiPercent:'100.00'}],
  expenses:[{...entry,id:'entry-1',reversalReason:null}],
};

function show(locale:'en'|'ar' = 'en') {
  const client = new QueryClient();
  const refresh = vi.spyOn(client,'invalidateQueries');
  render(<QueryClientProvider client={client}>
    <NavigationLocale.Provider value={locale}><CampaignExpenses data={campaign} /></NavigationLocale.Provider>
  </QueryClientProvider>);
  return refresh;
}

afterEach(() => {
  vi.restoreAllMocks();
  post.mockReset();
});

it('keeps the receipt after a lost response and refreshes all model totals after retry', async () => {
  const refresh = show();
  post.mockRejectedValueOnce(new Error('Timed out')).mockResolvedValueOnce({repeated:true});
  const input = screen.getByLabelText('Supplier / invoice / line');
  fireEvent.change(input, {target:{value:entry.reference}});
  fireEvent.change(screen.getByLabelText('Amount'), {target:{value:entry.amount}});
  fireEvent.change(screen.getByLabelText('Date (UTC)'), {target:{value:entry.incurredOn}});
  fireEvent.click(screen.getByText('Record expense'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Timed out');
  expect(input).toHaveValue(entry.reference);
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Record expense'));
  expect(await screen.findByRole('status')).toHaveTextContent('Already recorded');
  expect(post).toHaveBeenLastCalledWith('/campaigns/summer/expenses',entry);
  expect(refresh).toHaveBeenCalledWith({queryKey:['marketing','attribution']});
});

it('requires an explicit reason to reverse a paid item', async () => {
  show();
  post.mockResolvedValueOnce({repeated:false});
  fireEvent.click(screen.getByText('Reverse expense'));
  expect(screen.getByLabelText('Reason for reversal')).toBeRequired();
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Reason for reversal'),{target:{value:'Refunded'}});
  fireEvent.click(screen.getByText('Confirm reversal'));
  expect(await screen.findByRole('status')).toHaveTextContent('Expense reversed.');
  expect(post).toHaveBeenCalledWith('/campaigns/summer/expenses',{reverse:'entry-1',reason:'Refunded'});
});

it('keeps costs and return visible in Arabic without granting update actions to readers', () => {
  vi.spyOn(useAuthStore.getState(),'hasPermission').mockImplementation(p => p === 'campaigns:read');
  show('ar');
  expect(screen.getByText('100.00%')).toBeInTheDocument();
  expect(screen.getByText('KWD 2.001')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
