import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AcceptInvitation from './page';

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});
it('does not submit credentials for a missing token', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  render(<AcceptInvitation />);
  expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
  expect(fetch).not.toHaveBeenCalled();
});
it('redacts the invitation URL and blocks mismatched passwords', async () => {
  window.history.replaceState({}, '', '/accept-invitation?token=synthetic-token-for-unit-test');
  const fetch = vi.fn().mockResolvedValue({ok:true,json:async()=>({data:{status:'PENDING',organisationName:'Pilot',email:'member@example.test'}})});
  vi.stubGlobal('fetch', fetch);
  render(<AcceptInvitation />);
  await screen.findByText('Join Pilot');
  expect(window.location.search).toBe('');
  fireEvent.change(screen.getByLabelText('Confirm password'), { target:{value:'mismatch'} });
  fireEvent.submit(screen.getByText('Join workspace').closest('form')!);
  await waitFor(() => expect(screen.getByText('Passwords do not match.')).toBeInTheDocument());
  expect(fetch).toHaveBeenCalledTimes(1);
});
