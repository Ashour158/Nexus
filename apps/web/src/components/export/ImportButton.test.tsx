import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ImportButton } from './ImportButton';

const permissions = vi.hoisted(() => new Set<string>());
vi.mock('@/i18n/provider', () => ({ useI18n: () => ({ t: () => 'Import' }) }));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (state: { hasPermission: (permission: string) => boolean }) => boolean) =>
    select({ hasPermission: permission => permissions.has(permission) }),
}));
vi.mock('../import/csv-import-dialog', () => ({ CsvImportDialog: ({ entity }: { entity: string }) => <div>{entity} dialog</div> }));
afterEach(() => { cleanup(); permissions.clear(); });

it.each(['accounts', 'leads', 'contacts', 'deals', 'tasks', 'activities'] as const)(
  'opens the %s importer with both data and destination permissions', module => {
    permissions.add((module === 'tasks' ? 'activities' : module) + ':create');
    const view = render(<ImportButton module={module} />);
    expect(screen.queryByRole('button')).toBeNull();
    permissions.add('data:import');
    view.rerender(<ImportButton module={module} />);
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect(screen.getByText(module + ' dialog')).toBeInTheDocument();
    permissions.clear();
    permissions.add('data:import');
    view.rerender(<ImportButton module={module} />);
    expect(screen.queryByRole('button')).toBeNull();
  },
);
