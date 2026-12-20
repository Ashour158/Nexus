import type { PaginatedResult } from '@nexus/shared-types';

/** Never present a truncated agenda as complete if the set moved during a refresh. */
export async function collectPages<T extends { id: string }>(
  read: (page: number) => Promise<PaginatedResult<T>>, signal?: AbortSignal,
) {
  const first = await read(1);
  const rows = [...first.data];
  for (let page = 2; page <= first.totalPages; page++) {
    signal?.throwIfAborted();
    const result = await read(page);
    if (result.page !== page || result.total !== first.total || !result.data.length) {
      throw new Error('Records changed while loading. Refresh to try again.');
    }
    rows.push(...result.data);
  }
  if (typeof first.total === 'number' && (rows.length !== first.total || new Set(rows.map(r => r.id)).size !== rows.length)) {
    throw new Error('Incomplete results. Refresh to try again.');
  }
  return { ...first, data: rows, page: 1, totalPages: 1, hasNextPage: false, hasPrevPage: false, limit: rows.length };
}
