import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import { AssigneePicker } from './assignee-picker';

vi.mock('@/hooks/use-users', () => ({
  useUsers: ({ page }: { page: number }) => ({
    data: {
      totalPages: 2,
      data: page === 1
        ? Array.from({ length: 7 }, (_, i) => ({
          id: 'opaque-internal-' + i, firstName: 'Pilot', lastName: 'Tester', directoryLabel: 'West',
        }))
        : [{ id: 'agent-51', firstName: 'Harper', lastName: 'Smith' }],
    },
  }),
}));

function Form() {
  const [id, setId] = useState('');
  return <AssigneePicker id="test" value={id} onChange={setId} />;
}

it('distinguishes identical names without raw ids and preserves selection across pages', () => {
  render(<Form />);
  const choices = screen.getAllByRole('option', { name: /Pilot Tester.*West/ }).map(o => o.textContent);
  expect(new Set(choices).size).toBe(7);
  expect(choices.join('')).not.toContain('opaque-internal');
  fireEvent.click(screen.getByText('Next agents'));
  const select = screen.getByRole('combobox') as HTMLSelectElement;
  fireEvent.change(select, { target: { value: 'agent-51' } });
  fireEvent.click(screen.getByText('Previous agents'));
  expect(select.value).toBe('agent-51');
  expect(select.selectedOptions[0].textContent).toContain('Harper Smith');
});
