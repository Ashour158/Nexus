import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { RecordTab, RecordWorkspace } from './record-tabs';

const route = vi.hoisted(() => ({ pathname: '/deals/1', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => route.pathname,
  useRouter: () => ({ push: route.push }),
}));

describe('record navigation', () => {
  it('reuses renamed tabs, switches records and clears the workspace on an identity change', () => {
    const view = (title: string, identity = 'one') => (
      <RecordWorkspace key={identity}><RecordTab title={title} /></RecordWorkspace>
    );
    const { rerender } = render(view('Initial'));
    rerender(view('Renewal'));
    expect(screen.queryByText('Initial')).not.toBeInTheDocument();
    route.pathname = '/accounts/2';
    rerender(view('Customer'));
    expect(screen.getByRole('link', { name: 'Renewal' })).toHaveAttribute('href', '/deals/1');
    fireEvent.click(screen.getByRole('button', { name: 'Close Customer' }));
    expect(route.push).toHaveBeenCalledWith('/deals/1');
    rerender(view('Other', 'two'));
    expect(screen.queryByText('Renewal')).not.toBeInTheDocument();
  });
});
