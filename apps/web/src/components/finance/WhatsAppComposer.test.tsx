import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiClients } from '@/lib/api-client';
import { WhatsAppComposer } from './WhatsAppComposer';

vi.mock('@/lib/api-client', () => ({ apiClients: { comms: { get: vi.fn(), post: vi.fn() } } }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ tenantId: 'tenant', hasPermission: () => true }),
}));

const to = '+201012345678';
const catalog = [{ name: 'follow_up', category: 'UTILITY', language: 'en_US', body: 'Hi {{2}}, review {{1}} today, {{2}}.' }];
const api = apiClients.comms;
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
function show(state: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.get).mockImplementation(async path => path.endsWith('/window') ? { state } : catalog);
  const node = (phone: string) => <QueryClientProvider client={qc}><WhatsAppComposer to={phone} contactId="c" /></QueryClientProvider>;
  const view = render(node(to));
  return (phone: string) => view.rerender(node(phone));
}

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

it('restricts expired sessions to approved templates and sends variables in provider order', async () => {
  vi.mocked(api.post).mockResolvedValue({ messageId: 'wamid' });
  show('TemplateOnly');
  await screen.findByText(/follow_up/);
  expect(screen.queryByLabelText('WhatsApp message')).toBeNull();
  fill('Approved template', 'follow_up/en_US');
  fill('Variable 2', 'Alex');
  const send = screen.getByRole('button', { name: 'Send template' });
  expect(send).toBeDisabled();
  fill('Variable 1', 'Q-18');
  expect(screen.getByLabelText('Template preview')).toHaveTextContent('Hi Alex, review Q-18 today, Alex.');
  fireEvent.click(send);
  await screen.findByText('Message sent.');
  expect(api.post).toHaveBeenCalledWith('/whatsapp/send', {
    to, contactId: 'c', type: 'template', templateName: 'follow_up', templateLanguage: 'en_US',
    templateComponents: [{ type: 'body', parameters: [{ type: 'text', text: 'Q-18' }, { type: 'text', text: 'Alex' }] }],
  });
});

it.each(['OptedOut', 'NoConsent'])('requires evidence to record consent while %s', async state => {
  show(state);
  const opt = await screen.findByRole('button', { name: 'Save opt-in' });
  expect(opt).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Send/ })).toBeNull();
  fill('Consent evidence', 'Customer form #234');
  fireEvent.click(opt);
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/whatsapp/consent', {
    to, granted: true, evidence: 'Customer form #234',
  }));
});

it('retains failed drafts and isolates them when switching recipients', async () => {
  vi.mocked(api.post).mockRejectedValue(new Error('Provider unavailable'));
  const changeRecipient = show('SessionOpen24h');
  await screen.findByLabelText('WhatsApp message');
  fill('WhatsApp message', 'Private draft');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable');
  expect(screen.getByLabelText('WhatsApp message')).toHaveValue('Private draft');
  changeRecipient('+966551234567');
  expect(await screen.findByLabelText('WhatsApp message')).toHaveValue('');
});

it('refreshes available templates and clears stale selections', async () => {
  vi.mocked(api.post).mockResolvedValue([{ ...catalog[0], name: 'new_template', body: 'Hello.' }]);
  show('TemplateOnly');
  await screen.findByText(/follow_up/);
  fill('Approved template', 'follow_up/en_US');
  fireEvent.click(screen.getByRole('button', { name: 'Sync templates' }));
  await screen.findByText(/new_template/);
  expect(api.post).toHaveBeenCalledWith('/whatsapp/templates/sync', {});
  expect(screen.queryByLabelText('Variable 1')).toBeNull();
});

it('requests approval with a verified quote reference, selected payment route and read-only preview', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.get).mockResolvedValueOnce({ state: 'TemplateOnly' })
    .mockResolvedValueOnce([{ ...catalog[0], body: 'Quote {{1}} for {{2}} {{3}}' }]);
  vi.mocked(api.post).mockResolvedValue({ approvalId: 'offer', messageId: 'wamid' });
  render(<QueryClientProvider client={qc}>
    <WhatsAppComposer to={to} quote={{ id: 'q', number: 'Q-111', total: '1000.01', currency: 'EGP' }} />
  </QueryClientProvider>);
  fireEvent.click(await screen.findByLabelText('Request buyer approval'));
  await screen.findByText(/follow_up/);
  fill('Approved template', 'follow_up/en_US');
  fill('Payment provider', 'TAP');
  expect(screen.getByLabelText('Template preview')).toHaveTextContent('Quote Q-111 for 1000.01 EGP');
  expect(screen.queryByLabelText('Variable 1')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send approval request' }));
  await screen.findByText('Approval request sent.');
  expect(api.post).toHaveBeenCalledWith('/whatsapp/send-quote/q', {
    to, provider: 'TAP', templateName: 'follow_up', templateLanguage: 'en_US',
  });
});
