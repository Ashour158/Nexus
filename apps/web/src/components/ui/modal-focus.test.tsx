import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Modal } from './modal';

it('preserves typing focus on rerender, traps active controls and restores the opener on close', () => {
  const first = vi.fn();
  const latest = vi.fn();
  const show = (open: boolean, onClose: () => void) => <>
    <button>Start</button>
    <Modal open={open} title="Edit" onClose={onClose}>
      <input aria-label="Subject" />
      <button disabled>Save</button>
    </Modal>
  </>;
  const view = render(show(false, first));
  const opener = screen.getByText('Start');
  opener.focus();
  view.rerender(show(true, first));
  const field = screen.getByLabelText('Subject');
  field.focus();
  view.rerender(show(true, latest));
  expect(field).toHaveFocus();
  fireEvent.keyDown(field, { key: 'Tab' });
  expect(screen.getByLabelText('Close modal')).toHaveFocus();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(latest).toHaveBeenCalledOnce();
  expect(first).not.toHaveBeenCalled();
  view.rerender(show(false, latest));
  expect(opener).toHaveFocus();
});
