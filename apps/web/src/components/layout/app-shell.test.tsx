import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { AppShell } from './app-shell';
import { useUiStore } from '@/stores/ui.store';

const testUser = vi.hoisted(() => ({ admin: false, navigate: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/deals/126',
  useRouter: () => ({ push: testUser.navigate }),
}));
vi.mock('@/stores/auth.store', () => {
  const session = { displayName: 'Test Rep', userId: 'u', tenantId: 't', roles: ['SALES_REP'], hasPermission: (permission: string) => testUser.admin || ['quotes:read', 'deals:read', 'accounts:read'].includes(permission), isAdmin: () => testUser.admin };
  return { useAuthStore: Object.assign((select: (s: typeof session) => unknown) => select(session), {
    getState: () => session,
  }) };
});
vi.mock('@/components/notifications/notification-bell', () => ({ NotificationBell: () => null }));
vi.mock('@/hooks/use-saved-searches', () => ({
  useCreateSavedSearch: () => ({}),
  useDeleteSavedSearch: () => ({}),
  useSavedSearches: () => ({ data: [] }),
  useRecentSearches: () => ({ data: [] }),
}));

afterEach(() => {
  testUser.admin = false;
  useUiStore.setState({ sidebarCollapsed: false, sidebarOpenOnMobile: false });
  vi.unstubAllGlobals();
});

describe('Workspace navigation', () => {
  it('keeps the active module and full directory reachable from the collapsed rail', () => {
    render(<AppShell>content</AppShell>);
    fireEvent.keyDown(document, { key: 'b', ctrlKey: true });
    expect(screen.getByRole('button', { name: 'Expand navigation' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Deals' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: 'All modules' }));
    const directory = within(screen.getByRole('dialog'));
    expect(directory.getAllByRole('link', { name: 'Quotes' })).toHaveLength(1);
    expect(directory.queryByRole('link', { name: 'Users' })).toBeNull();
    expect(directory.queryByRole('link', { name: 'Invoices' })).toBeNull();
    fireEvent.change(directory.getByRole('searchbox'), { target: { value: 'companies' } });
    expect(directory.getByRole('link', { name: 'Accounts' })).toHaveAttribute('href', '/accounts');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('includes administrator destinations and Arabic captions for an Arabic admin', () => {
    testUser.admin = true;
    render(<AppShell locale="ar">content</AppShell>);
    fireEvent.click(screen.getByRole('button', { name: 'كل الوحدات' }));
    expect(within(screen.getByRole('dialog')).getByRole('link', { name: 'المستخدمون' }))
      .toHaveAttribute('href', '/settings/users');
  });

  it('opens and dismisses mobile navigation without changing desktop preferences', () => {
    const media = window.matchMedia('(max-width: 767px)');
    vi.stubGlobal('matchMedia', () => ({ ...media, matches: true }));
    useUiStore.setState({ sidebarCollapsed: true });
    render(<AppShell>content</AppShell>);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation' }));
    expect(document.body.style.overflow).toBe('hidden');
    const close = screen.getByRole('button', { name: 'Close sidebar' });
    expect(close).toHaveFocus();
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(document.body.style.overflow).toBe('');
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(useUiStore.getState().sidebarOpenOnMobile).toBe(false);
  });

  it('opens global search by keyboard and routes to the selected result', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ hits: [
        { id: '1', type: 'deal', title: 'Renewal', href: '/deals/1' },
        { id: '2', type: 'account', title: 'Renewal Co', href: '/accounts/2' },
      ] }),
    }));
    render(<AppShell>content</AppShell>);
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    const input = screen.getByRole('textbox', { name: 'Search Nexus' });
    expect(input).toHaveFocus();
    for (const name of ['New Lead', 'New Deal', 'New Task', 'Log Call']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    fireEvent.change(input, { target: { value: 'Renewal' } });
    await screen.findByText('Renewal Co');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(testUser.navigate).toHaveBeenCalledWith('/accounts/2');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
