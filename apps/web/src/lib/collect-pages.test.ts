import { expect, it } from 'vitest';
import { collectPages } from './collect-pages';

function read(page: number) {
  const data = Array.from({ length: page === 1 ? 100 : 51 }, (_, i) => ({ id: String((page - 1) * 100 + i) }));
  return Promise.resolve({ page, data, total: 151, totalPages: 2, limit: 100, hasNextPage: page === 1, hasPrevPage: page > 1 });
}

it('retains the last task and unique total across a full and partial page', async () => {
  const result = await collectPages(read);
  expect(result.data).toHaveLength(151);
  expect(result.data.at(-1)?.id).toBe('150');
});

it('rejects a repeated page, overlapping rows or an interrupted refresh', async () => {
  await expect(collectPages(() => read(1))).rejects.toThrow('Records changed');
  await expect(collectPages(async page => {
    const result = await read(page);
    result.data[0].id = '0';
    return result;
  })).rejects.toThrow('Incomplete');
  const controller = new AbortController();
  controller.abort();
  await expect(collectPages(read, controller.signal)).rejects.toThrow();
});
