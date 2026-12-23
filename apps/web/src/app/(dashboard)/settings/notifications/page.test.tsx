import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import NotificationSettingsPage from './page';

vi.mock('@/hooks/use-notification-preferences', () => ({
  NOTIFICATION_CHANNELS: ['IN_APP'], useNotificationPreferences: () => ({data:{}}),
  useUpdateNotificationPreference: () => ({}),
}));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({hasPermission: () => false}),
}));

it('keeps personal channel and event preferences available without exposing workspace switches', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json({data:url.endsWith('categories') ? {} :
    [{key:'due',label:'Task due',group:'TASKS',enabled:true}]})));
  try {
    render(<NotificationSettingsPage />);
    expect(await screen.findByText('Task due')).toBeVisible();
    expect(screen.getByText('My Channels')).toBeVisible();
    expect(screen.queryByText(/Enable All|Turn All Off|^System Reminders/)).toBeNull();
  } finally { vi.unstubAllGlobals(); }
});
