import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Company from './page';
import Pipelines from './pipelines/page';


const fixture = vi.hoisted(() => ({
  company: { name: 'Company', industry: 'Specialty', country: 'EG', currency: 'OLD' },
  save: vi.fn(), roles: ['ADMIN'],
}));
vi.mock('@/hooks/use-org', () => ({
  useCompany: () => ({ data: fixture.company, reporting: {data: "EGP"} }),
  useUpsertCompany: () => ({ mutateAsync: fixture.save }),
}));
vi.mock('@/hooks/use-pipelines', () => ({
  usePipelines: () => ({ data: [{ id: 'pipeline', name: 'Direct', currency: 'EGP' }] }),
  useStages: () => ({ data: [{ id: 'stage', name: 'Discovery', probability: 20, order: 1 }] }),
  useArchivePipeline: () => ({isPending:false}), useCreatePipeline: () => ({}), useUpdatePipeline: () => ({isPending:false}),
  useSaveStages: () => ({isPending:false,mutateAsync:vi.fn()}), useCreateStage: vi.fn(), useUpdateStage: vi.fn(), useDeleteStage: vi.fn(),
}));

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: object) => unknown) =>
    select({ roles: fixture.roles, hasPermission: () => true }),
}));
afterEach(() => { cleanup(); fixture.roles = ['ADMIN']; });

it('keeps saved company values available alongside governed choices', () => {
  render(<Company />);
  for (const [label, previous, next] of [
    ['Industry', 'Specialty', 'Healthcare'], ['Country', 'EG', 'Egypt'],
  ]) {
    const select = screen.getByRole('combobox', { name: label }) as HTMLSelectElement;
    expect(select.value).toBe(previous);
    fireEvent.change(select, { target: { value: next } });
    expect(select.value).toBe(next);
    fireEvent.change(select, { target: { value: previous } });
    expect(select.value).toBe(previous);
  }
  expect(screen.getByText('EGP')).toBeTruthy();
  expect(screen.getByText(/Previous profile value OLD/)).toBeTruthy();
  expect(screen.getByRole('link',{name:'Manage currency and rates'}).getAttribute('href')).toBe('/settings/currencies');
  expect(screen.getByRole('link', { name: 'Sales pipelines and stages' }).getAttribute('href')).toBe('/settings/company/pipelines');
});

it('preserves read access but limits configuration controls to super administrators', () => {
  render(<Pipelines />);
  expect(screen.getByText(/Discovery/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /New Pipeline/ })).toBeNull();
  cleanup();
  fixture.roles = ['SUPER_ADMIN'];
  render(<Pipelines />);
  expect(screen.getByRole('button', { name: /New Pipeline/ })).toBeTruthy();
});

it('keeps duplicate stage edits unsaved and explains why', () => {
  fixture.roles = ['SUPER_ADMIN'];
  render(<Pipelines />);
  fireEvent.click(screen.getByRole('button',{ name: 'Edit stages' }));
  fireEvent.click(screen.getByRole('button',{ name: /Add Stage/ }));
  fireEvent.change(screen.getByDisplayValue('New stage'), {target:{ value:' discovery '}});
  fireEvent.click(screen.getByRole('button',{name:'Save Changes'}));
  expect(screen.getByText(/Nothing saved/)).toBeTruthy();
});
