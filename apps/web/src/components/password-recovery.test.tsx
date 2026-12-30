import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PasswordRecovery } from './password-recovery';

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

it('requires a complete reset link before collecting credentials', async () => {
  render(<PasswordRecovery mode="reset" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
  expect(screen.queryByLabelText('New password')).toBeNull();
});

it('accepts a workspace hint without disclosing account existence', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
  vi.stubGlobal('fetch', fetch);
  render(<PasswordRecovery mode="forgot" />);
  fireEvent.change(screen.getByLabelText('Work email'), { target: { value: 'pilot@example.test' } });
  fireEvent.change(screen.getByLabelText('Workspace slug'), { target: { value: 'pilot' } });
  fireEvent.submit(screen.getByText('Request reset link').closest('form')!);
  expect(await screen.findByRole('status')).toHaveTextContent('If your account is eligible');
  expect(fetch).toHaveBeenCalledWith('/bff/auth/auth/forgot-password', expect.objectContaining({
    body: JSON.stringify({ email: 'pilot@example.test', workspaceSlug: 'pilot' }),
  }));
});

it('redacts the reset URL and posts only after matching confirmation', async () => {
  const token = 'synthetic-token-for-unit-test';
  window.history.replaceState({}, '', '/reset-password?token=' + token);
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true }) });
  vi.stubGlobal('fetch', fetch);
  render(<PasswordRecovery mode="reset" />);
  const password = await screen.findByLabelText('New password');
  expect(window.location.search).toBe('');
  const newPassword = 'SyntheticExample42!';
  fireEvent.change(password, { target: { value: newPassword } });
  const form = screen.getByText('Save new password').closest('form')!;
  fireEvent.submit(form);
  expect(await screen.findByRole('alert')).toHaveTextContent('Passwords do not match');
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: newPassword } });
  fireEvent.submit(form);
  expect(await screen.findByRole('status')).toHaveTextContent('Password changed');
  expect(fetch).toHaveBeenCalledWith('/bff/auth/auth/reset-password', expect.objectContaining({
    body: JSON.stringify({ token, newPassword }), referrerPolicy: 'no-referrer',
  }));
});
