import { expect, it, vi } from 'vitest';
import { applyWork } from './bulk-work';

it('isolates each failure, requires a matching receipt and never retries automatically', async () => {
  const rows = ['1', '2', '2', '3', '4', '5', '6'].map(id => ({ id, subject: 'Task ' + id }));
  const write = vi.fn()
    .mockResolvedValueOnce({ id: '1', priority: 'HIGH' })
    .mockRejectedValueOnce({ response: { status: 423 } })
    .mockRejectedValueOnce({ response: { status: 403 } })
    .mockRejectedValueOnce(new Error('disconnect'))
    .mockResolvedValueOnce({ id: 'wrong', priority: 'HIGH' })
    .mockResolvedValueOnce({ id: '6', priority: 'HIGH' });
  const result = await applyWork(rows, 'HIGH', write);
  expect(write).toHaveBeenCalledTimes(6);
  expect(result.changed).toBe(2);
  expect(result.issues.map(i => i.id)).toEqual(['2', '3', '4', '5']);
  expect(result.issues.map(i => i.reason)).toMatchObject(['Record locked', 'No permission', expect.stringContaining('unconfirmed'), expect.stringContaining('unconfirmed')]);
});

it('requires a positive archive receipt and rejects oversized selections before writing', async () => {
  const rows = ['a', 'b'].map(id => ({ id, subject: 'Task' }));
  const write = vi.fn().mockResolvedValueOnce({ id: 'a', deleted: true }).mockResolvedValueOnce({ id: 'b' });
  expect((await applyWork(rows, 'archive', write)).changed).toBe(1);
  await expect(applyWork(Array.from({ length: 101 }, (_, i) => ({ id: String(i), subject: '' })), 'archive', write)).rejects.toThrow('100');
  expect(write).toHaveBeenCalledTimes(2);
});
