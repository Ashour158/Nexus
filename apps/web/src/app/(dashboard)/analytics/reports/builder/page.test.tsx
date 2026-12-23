import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ReportBuilder from './page';

const run = vi.hoisted(() => vi.fn(async () => ({ analyticsAvailable: true, rows: [], columns: [] })));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('dataset=activities') }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({
    roles: ['SALES_REP'],
    hasPermission: (permission: string) => ['analytics:read', 'activities:read:all'].includes(permission),
  }),
}));
vi.mock('@/components/bi/schedule-dialog', () => ({ ScheduleDialog: () => null }));
vi.mock('@/hooks/use-bi', () => ({
  runAdHocReport: run,
  useFieldCatalog: () => ({ data: {
    measures: [{ key: 'activity_id', label: 'Activity' }],
    dimensions: [{ key: 'activity_type', label: 'Activity type' }],
  } }),
  useCreateReport: () => ({}),
  useDeleteReport: () => ({}),
  useReports: () => ({ data: [] }),
}));

it('runs Activities immediately for a rep and keeps restricted datasets and empty drafts disabled', async () => {
  render(<ReportBuilder />);
  const submit = screen.getByRole('button', { name: 'Run Report' });
  fireEvent.click(submit);
  await waitFor(() => expect(submit).toBeEnabled());
  expect(run).toHaveBeenCalledWith({
    dataset: 'activities', measures: [{ field: 'activity_id', agg: 'count_distinct', alias: 'activity_count' }],
    dimensions: [{ field: 'activity_type' }], filters: [], limit: 200,
  });
  for (const remove of screen.getAllByLabelText('Remove item')) fireEvent.click(remove);
  expect(submit).toBeDisabled();
  const dataset = screen.getByLabelText(/Primary Dataset/);
  fireEvent.change(dataset, { target: { value: 'deals' } });
  expect(submit).toBeDisabled();
  fireEvent.change(dataset, { target: { value: 'activities' } });
  expect(submit).toBeEnabled();
  expect(screen.getByDisplayValue('activity_count')).toBeInTheDocument();
  expect(run).toHaveBeenCalledTimes(1);
});
