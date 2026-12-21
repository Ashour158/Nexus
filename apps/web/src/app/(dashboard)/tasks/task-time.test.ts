import { expect, it } from 'vitest';
import { taskDueChange, toDateInput } from './task-time';

it('retains exact callback instants when only another task field changes', () => {
  const original = '2027-05-01T20:30:45.123Z';
  expect(taskDueChange(toDateInput(original), original)).toEqual({});
  expect(taskDueChange('', original)).toEqual({ dueDate: null });
  expect(taskDueChange('', null)).toEqual({});
});

it('interprets the chosen date and time as local on create and reschedule', () => {
  const local = '2027-01-21T15:21';
  const dueDate = new Date(2027, 0, 21, 15, 21).toISOString();
  expect(toDateInput(dueDate)).toBe(local);
  expect(taskDueChange(local, null)).toEqual({ dueDate });
  expect(taskDueChange(local, '2027-01-10T08:00:00.000Z')).toEqual({ dueDate });
});
