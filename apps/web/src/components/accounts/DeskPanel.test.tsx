import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { DeskPanel } from './DeskPanel';

const mock = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
  grants: new Set<string>(),
}));
vi.mock('@/lib/api-client', () => ({ api: mock }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) =>
    select({
      userId: 'seller',
      tenantId: 'tenant',
      hasPermission: (p: string) => mock.grants.has(p),
    }),
}));

it('shows totals beyond page one without exposing case actions in reporting mode', async () => {
  mock.grants.add('tickets:create');
  mock.get.mockResolvedValue({ ...summary, total: 42, priorities: [{ priority: 'HIGH', count: 42 }],
    expiresAt: new Date(Date.now()+3600000).toISOString() });
  mount(false, 'en', true);
  expect(await screen.findByText('100%')).toBeTruthy();
  expect(screen.getByText('42')).toBeTruthy();
  expect(screen.getByText(/renewal due/)).toBeTruthy();
  expect(screen.queryByText('Open a case in Desk')).toBeNull();
});

const url = '/accounts/account%2Fone/desk';
const summary = {
  connected: true,
  create: true,
  referrals: false,
  asOf: '2027-01-01T10:00:00Z',
  total: 0,
  cases: [],
};
function mount(intakeOnly = false, locale = 'en', reportOnly = false) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <NavigationLocale.Provider value={locale}>
      <DeskPanel reportOnly={reportOnly}
        intakeOnly={intakeOnly}
        accountId="account/one"
        deals={[
          { id: 'mine', name: 'Renewal', ownerId: 'seller' },
          { id: 'other', name: 'Restricted', ownerId: 'manager' },
        ]}
      />
      </NavigationLocale.Provider>
    </QueryClientProvider>,
  );
  return client;
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.grants = new Set(['tickets:create', 'deals:update']);
  mock.get.mockResolvedValue(summary);
});
it('submits scoped seller requests without querying support history', async () => {
  mock.grants.clear();
  mock.get.mockResolvedValue({ connected: true, create: true, contacts: [{ id: 'buyer', name: 'Buyer' }] });
  mock.post.mockResolvedValue({ case: { number: 'S42' } });
  const client = mount(true);
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'buyer' } });
  fireEvent.click(await screen.findByText('Open a case in Desk'));
  const subject = screen.getByLabelText('Subject');
  fireEvent.change(subject, { target: { value: 'Request' } });
  fireEvent.submit(subject.closest('form')!);
  expect(await screen.findByText(/S42 confirmed/)).toBeTruthy();
  expect(mock.post).toHaveBeenCalledWith(url + '/intake', expect.objectContaining({ contactId: 'buyer' }));
  expect(mock.get.mock.calls.every(([path]) => path.startsWith(url + '/intake?'))).toBe(true);
  expect(screen.queryByText(/No Desk cases/)).toBeNull();
  mock.get.mockRejectedValue({ response: { status: 403 } });
  await client.invalidateQueries();
  await screen.findByText(/access to Desk history is restricted/);
  expect(screen.queryByText(/S42 confirmed/)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it('keeps a standalone workspace free of Desk actions and referral calls', async () => {
  mock.get.mockResolvedValue({ connected: false });
  const client = mount();
  await waitFor(() =>
    expect(client.getQueryData(['desk', 'tenant', 'seller', 'account/one', 1])).toEqual({ connected: false }),
  );
  expect(screen.queryByRole('region', { name: 'Nexus Desk' })).toBeNull();
  expect(mock.get).toHaveBeenCalledTimes(1);
  expect(mock.get).toHaveBeenCalledWith(url + '?page=1', expect.anything());
});

it('distinguishes denied history from zero cases and rechecks viewer grants on retry', async () => {
  mock.get
    .mockRejectedValueOnce({ response: { status: 403 } })
    .mockResolvedValue({ ...summary, referrals: true });
  mock.grants.clear();
  mount();
  await screen.findByText(/access to Desk history is restricted/);
  expect(screen.queryByText(/No Desk cases/)).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByText(/No Desk cases/);
  expect(screen.queryByText('Open a case in Desk')).toBeNull();
  expect(mock.get).toHaveBeenCalledTimes(2);
});

it('keeps actions hidden when the connection does not grant them, even if CRM grants them', async () => {
  mock.get.mockResolvedValue({ ...summary, create: false });
  mount();
  await screen.findByText(/No Desk cases/);
  expect(screen.queryByText('Open a case in Desk')).toBeNull();
  expect(mock.get).toHaveBeenCalledTimes(1);
});

it('reuses a lost submission intent and creates a new one only after confirmation', async () => {
  mock.post
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValueOnce({ case: { number: 'D-41' } })
    .mockResolvedValueOnce({ case: { number: 'D-42' } });
  mount();
  fireEvent.click(await screen.findByText('Open a case in Desk'));
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Submit to Desk' }));
  const fill = () => {
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Printer offline' } });
    fireEvent.change(screen.getByLabelText('Details shared with Desk'), { target: { value: 'Paper jam' } });
  };
  fill();
  submit();
  await screen.findByText(/Case not confirmed/);
  submit();
  await screen.findByText('Desk case D-41 confirmed.');
  expect(mock.post.mock.calls[0]).toEqual([
    url,
    {
      subject: 'Printer offline',
      description: 'Paper jam',
      priority: 'MEDIUM',
      intentId: expect.any(String),
    },
  ]);
  expect(mock.post.mock.calls[1]).toEqual(mock.post.mock.calls[0]);
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Submit to Desk' }).hasAttribute('disabled')).toBe(false),
  );
  expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('');
  fill();
  submit();
  await screen.findByText('Desk case D-42 confirmed.');
  expect(mock.post.mock.calls[2][1].intentId).not.toBe(mock.post.mock.calls[0][1].intentId);
});

it.each(['accept', 'decline'])(
  'allows only owned deals and refreshes after referral %s',
  async (decision) => {
    mock.get
      .mockResolvedValueOnce({ ...summary, referrals: true })
      .mockResolvedValueOnce([{ id: 'ref/42', createdAt: '2026-01-01T10:00:00Z',
        evidence: { caseNumber:'T-42', buyer:'Ranya', requestedAt:'2026-01-01T09:00:00Z', excerpt:'Please renew' } }])
      .mockImplementation(async (path: string) =>
        path.includes('/referrals') ? [] : { ...summary, referrals: true },
      );
    mock.patch.mockResolvedValue({});
    mount();
    await screen.findByText(/Desk referral/);
    expect(screen.getByText('Ranya')).toBeTruthy();
    expect(screen.getByText('#T-42')).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Restricted' })).toBeNull();
    if (decision === 'accept') {
      fireEvent.change(screen.getByLabelText('Your deal'), { target: { value: 'mine' } });
      fireEvent.click(screen.getByText('Accept and link'));
    } else fireEvent.click(screen.getByText('Decline'));
    await screen.findByText(decision === 'accept' ? 'Referral linked to your deal.' : 'Referral declined.');
    expect(mock.patch).toHaveBeenCalledWith(
      url + '/referrals/ref%2F42',
      decision === 'accept' ? { status: 'ACCEPTED', dealId: 'mine' } : { status: 'DECLINED' },
    );
    await waitFor(() => expect(screen.queryByText(/Desk referral/)).toBeNull());
  },
);

it('shows only a public thread and retries a lost reply with the same id', async () => {
  mock.grants.add('tickets:update');
  mock.get.mockImplementation(async (path: string) =>
    path.includes('conversation')
      ? {
          total: 1,
          messages: [{ id: 'm', author: 'CUSTOMER', body: 'Need assistance', createdAt: summary.asOf }],
        }
      : {
          ...summary,
          conversation: true,
          reply: true,
          total: 1,
          cases: [{ id: 't', number: 'T42', status: 'NEW', priority: 'HIGH', updatedAt: summary.asOf }],
        },
  );
  mock.post.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({});
  mount();
  fireEvent.click(await screen.findByText(/Public conversation/));
  await screen.findByText('Need assistance');
  fireEvent.change(screen.getByLabelText(/Public reply visible/), { target: { value: 'We can help.' } });
  fireEvent.click(screen.getByText('Send public reply'));
  await screen.findByText(/Reply not confirmed/);
  fireEvent.click(screen.getByText('Send public reply'));
  await screen.findByText('Public reply confirmed.');
  expect(mock.post.mock.calls[0]).toEqual(mock.post.mock.calls[1]);
});
it('reconciles after a lost tab without creating a new case', async () => {
  mock.get
    .mockResolvedValueOnce({ ...summary, pending: [{ intentId: 'uuid', createdAt: summary.asOf }] })
    .mockResolvedValue(summary);
  mock.post.mockResolvedValue({ case: { number: 'T-15' } });
  mount();
  fireEvent.click(await screen.findByText('Check existing case'));
  await screen.findByText('Desk case T-15 confirmed.');
  expect(mock.post).toHaveBeenCalledWith(url + '/recover', { intentId: 'uuid' });
});

it('waits for a confirmed contact choice and clears the previous case list on switching', async () => {
  const contacts = [
    { id: 'one', name: 'Rana' },
    { id: 'two', name: 'Salma' },
  ];
  mock.get
    .mockResolvedValueOnce({ connected: true, contacts })
    .mockResolvedValueOnce({
      ...summary,
      contacts,
      cases: [
        { id: 'c', number: 985, priority: 'HIGH', status: 'OPEN', updatedAt: new Date().toISOString() },
      ],
    })
    .mockResolvedValue({ ...summary, contacts, cases: [], total: 0 });
  mount();
  const picker = await screen.findByRole('combobox', { name: 'Desk contact' });
  expect(screen.queryByText(/No Desk cases/)).toBeNull();
  fireEvent.change(picker, { target: { value: 'one' } });
  await screen.findByText('#985');
  expect(mock.get).toHaveBeenCalledWith(url + '?page=1&contactId=one', expect.anything());
  fireEvent.change(await screen.findByRole('combobox', { name: 'Desk contact' }), {
    target: { value: 'two' },
  });
  await screen.findByText(/No Desk cases/);
  expect(screen.queryByText('#985')).toBeNull();
});

it('clears the current draft when a lost response is reconciled', async () => {
  mock.get.mockResolvedValueOnce(summary).mockImplementation(async () => ({
    ...summary,
    pending: [{ intentId: mock.post.mock.calls[0]![1].intentId, createdAt: new Date().toISOString() }],
  }));
  mock.post.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ case: { number: 'D-54' } });
  mount();
  fireEvent.click(await screen.findByText('Open a case in Desk'));
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'Install' } });
  fireEvent.change(screen.getByLabelText('Details shared with Desk'), { target: { value: 'Schedule' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit to Desk' }));
  fireEvent.click(await screen.findByText('Check existing case'));
  await screen.findByText('Desk case D-54 confirmed.');
  expect((screen.getByLabelText('Subject') as HTMLInputElement).value).toBe('');
  expect(mock.post.mock.calls[1]![1].intentId).toEqual(mock.post.mock.calls[0]![1].intentId);
});

it.each([404, 503])('distinguishes a missing record from a Desk outage (%s)', async (status) => {
  mock.get.mockRejectedValueOnce({ response: { status } });
  mount();
  await screen.findByText(status === 404 ? /could not find/ : /temporarily unavailable/);
  expect(screen.queryByText(/No Desk cases/)).toBeNull();
});
it('launches estimates only under the peer and CRM quote grants', async () => {
  mock.grants.add('quotes:read');
  mock.get.mockResolvedValue({
    ...summary,
    serviceCase: true,
    cases: [
      { id: 'case1', number: 'D-7', status: 'OPEN', priority: 'LOW', updatedAt: new Date().toISOString() },
    ],
    total: 1,
  });
  mount();
  expect(
    (await screen.findByRole('link', { name: 'Service estimate for case D-7' })).getAttribute('href'),
  ).toBe('/quotes/new?deskCaseId=case1&accountId=account%2Fone');
});

it('does not redisplay cached messages while confirming access on reopen', async () => {
  mock.get.mockResolvedValueOnce({
    ...summary, conversation: true, total: 1,
    cases: [{ id: 't', number: 'T42', status: 'NEW', priority: 'HIGH', updatedAt: summary.asOf }],
  }).mockResolvedValueOnce({
    total: 1, messages: [{ id: 'm', author: 'CUSTOMER', body: 'Restricted thread', createdAt: summary.asOf }],
  });
  let rejectRead!: (e: unknown) => void;
  mock.get.mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }));
  mount();
  const toggle = await screen.findByText(/Public conversation/);
  fireEvent.click(toggle);
  await screen.findByText('Restricted thread');
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(screen.queryByText('Restricted thread')).toBeNull();
  await screen.findByText(/Loading messages/);
  rejectRead({ response: { status: 403 } });
  await screen.findByText('Check access');
  expect(screen.queryByText(/Public conversation/)).toBeNull();
  expect(screen.queryByText('Restricted thread')).toBeNull();
  mock.get.mockRejectedValueOnce({response:{status:403}});
  fireEvent.click(screen.getByText('Check access'));
  await waitFor(() => expect(screen.getByText('Check access')).toBeEnabled());
  expect(screen.queryByText(/Public conversation/)).toBeNull();
});

it.each([[401, /Sign in again/], [409, /conflicts with/], [422, /could not accept/], [504, /temporarily unavailable/]] as const)(
  'distinguishes Desk response %s without showing an empty list',
  async (status, label) => {
    mock.get.mockRejectedValueOnce({ response: { status } });
    mount();
    await screen.findByText(label);
    expect(screen.queryByText(/No Desk cases/)).toBeNull();
  },
);


it('localizes seller intake without translating request values or revealing history', async () => {
  mock.grants.clear();
  mock.get.mockResolvedValue({ connected: true, create: true, contacts: [{ id: 'buyer', name: 'Buyer' }] });
  mock.post.mockResolvedValue({ case: { number: 'S42' } });
  mount(true, 'ar');
  fireEvent.change(await screen.findByRole('combobox', { name: 'جهة الاتصال في Desk' }), { target: { value: 'buyer' } });
  fireEvent.click(await screen.findByText('فتح تذكرة في Desk'));
  fireEvent.change(screen.getByLabelText('الموضوع'), { target: { value: 'تأخر التوصيل' } });
  fireEvent.change(screen.getByLabelText('التفاصيل التي ستُرسل إلى Desk'), { target: { value: 'Order A' } });
  fireEvent.change(screen.getByLabelText('الأولوية'), { target: { value: 'HIGH' } });
  fireEvent.click(screen.getByRole('button', { name: 'إرسال إلى Desk' }));
  await screen.findByText('تم تأكيد التذكرة S42.');
  expect(mock.post).toHaveBeenCalledWith(url + '/intake', expect.objectContaining({
    priority: 'HIGH', subject: 'تأخر التوصيل', description: 'Order A', contactId: 'buyer',
  }));
  expect(mock.get.mock.calls.every(([path]) => path.startsWith(url + '/intake?'))).toBe(true);
});

it('renders Arabic statuses and accessible labels while preserving public message text', async () => {
  mock.grants.add('tickets:update');
  mock.grants.add('quotes:read');
  mock.get.mockImplementation(async (path: string) => path.includes('/conversation?')
    ? { total: 1, messages: [{ id: 'm', author: 'CUSTOMER', body: 'Original note', createdAt: summary.asOf }] }
    : { ...summary, total: 1, serviceCase: true, conversation: true, reply: true,
      cases: [{ id: 'c', number: 'D-7', priority: 'HIGH', status: 'REOPENED', updatedAt: summary.asOf }] });
  mount(false, 'ar');
  await screen.findByText('أُعيد فتحها');
  expect(screen.getByText('مرتفعة', { selector: 'span' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'تقدير تكلفة الخدمة للتذكرة D-7' })).toBeTruthy();
  fireEvent.click(screen.getByText(/المحادثة العامة/));
  await screen.findByText('Original note');
  expect(screen.getByLabelText('رد علني يظهر للعميل')).toBeTruthy();
});

it('distinguishes unavailable service from a confirmed empty Arabic history', async () => {
  mock.get.mockRejectedValueOnce({ response: { status: 503 } }).mockResolvedValue(summary);
  mount(false, 'ar');
  await screen.findByText(/خدمة Desk غير متاحة مؤقتًا/);
  expect(screen.queryByText(/لا توجد تذاكر/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));
  await screen.findByText(/لا توجد تذاكر/);
});
