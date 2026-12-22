import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { NotificationAction, recordPath } from './notification-action';
import { roleGroups } from '@/config/navigation-visibility';

const origin = 'https://pilot.test';
it.each(['//external.test', '/\\external', 'javascript:alert(1)', '/a/..//other', '/api/data', 'https://external.test/deals'])('refuses %s', input => {
  expect(recordPath(input, origin)).toBeNull();
});
it('keeps internal links and preserves filters', () => {
  expect(recordPath(origin + '/deals/123?q=won#activity', origin)).toBe('/deals/123?q=won#activity');
});
it.each(['/tickets', '/support/tickets/t42', '/tickets/t42'])('opens a ticket from warning or breach %s', actionUrl => {
  const item = { id: 'a', title: 'SLA', body: '', createdAt: '', type: 'ticket', isRead: false, entityType: 'Ticket', entityId: 't42', actionUrl };
  render(<NotificationAction item={item} onRead={vi.fn()} onDetail={vi.fn()} className="">View ticket</NotificationAction>);
  expect(screen.getByRole('link', { name: 'View ticket' }).getAttribute('href')).toBe('/tickets/t42');
});
it('opens details with Enter and marks the item read', async () => {
  const user = userEvent.setup();
  const read = vi.fn();
  const detail = vi.fn();
  const item = { id: 'a', title: 'Update', body: 'Full message', createdAt: '', type: 'task', isRead: false };
  render(<NotificationAction item={item} onRead={read} onDetail={detail} className="">Update</NotificationAction>);
  screen.getByRole('button', { name: 'Update' }).focus();
  await user.keyboard('{Enter}');
  expect(detail).toHaveBeenCalledWith(item);
  expect(read).toHaveBeenCalledOnce();
});
it('prioritizes relevant groups without changing access', () => {
  const groups = ['sales', 'customer', 'product-revenue'].map(id => ({ id }));
  expect(roleGroups(groups, ['FINANCE']).map(g => g.id)).toEqual(['product-revenue', 'sales', 'customer']);
  expect(roleGroups(groups, ['SALES_REP'])).toEqual(groups);
});
