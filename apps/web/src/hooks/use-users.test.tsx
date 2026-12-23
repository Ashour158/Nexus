import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { http, HttpResponse } from 'msw';
import { server } from '@/test/msw/server';
import { setupMsw } from '@/test/msw/setup-msw';
import { useUsers, useRoles } from './use-users';

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
}

setupMsw();

describe('useUsers', () => {
  afterEach(() => server.resetHandlers());

  it('returns paginated users', async () => {
    server.use(
      http.get('*/users', ({ request }) => {
        const url = new URL(request.url);
        expect(url.searchParams.get('page')).toBe('1');
        expect(url.searchParams.get('limit')).toBe('100');
        return HttpResponse.json({
          success: true,
          data: {
            data: [
              {
                id: 'u1',
                firstName: 'Jane',
                lastName: 'Doe',
                email: 'jane@example.com',
                isActive: true,
              },
            ],
            total: 1,
            page: 1,
            limit: 100,
            totalPages: 1,
          },
        });
      })
    );

    const { result } = renderHook(() => useUsers(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.data).toHaveLength(1);
    expect(result.current.data?.data[0].firstName).toBe('Jane');
  });

  it.each([101, 500])('reaches member %i in unpaged selectors', async total => {
    const pages: number[] = [];
    server.use(http.get('*/users', ({ request }) => {
      const query = new URL(request.url).searchParams;
      const page = Number(query.get('page'));
      const limit = Number(query.get('limit'));
      const start = (page - 1) * limit;
      pages.push(page);
      const data = Array.from({ length: Math.min(total - start, limit) }, (_, i) => ({
        id: 'member-' + (start + i + 1), firstName: 'Alex', lastName: 'Lee', isActive: true,
      }));
      return HttpResponse.json({ success: true, data: { data, total, page, limit, totalPages: Math.ceil(total / limit) } });
    }));
    const { result } = renderHook(() => useUsers({ limit: 200 }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 5000 });
    expect(result.current.data?.data).toHaveLength(total);
    expect(result.current.data?.data.at(-1)?.id).toBe('member-' + total);
    expect(pages).toEqual(total === 101 ? [1, 2] : [1, 2, 3, 4, 5]);
  });

  it('isolates a page from an unpaged result, preserves filters and deduplicates boundary overlap', async () => {
    const pages: number[] = [];
    server.use(http.get('*/users', ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get('search')).toBe('Alex');
      const page = Number(query.get('page'));
      pages.push(page);
      const ids = page === 1 ? ['a', 'b'] : ['b', 'c'];
      return HttpResponse.json({ success: true, data: {
        data: ids.map(id => ({ id, firstName: 'Alex', lastName: 'Lee' })), page, limit: 100, totalPages: 2, total: 101,
      } });
    }));
    const { result } = renderHook(() => ({
      all: useUsers({ search: ' Alex ' }), first: useUsers({ page: 1, search: 'Alex' }),
    }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.all.isSuccess && result.current.first.isSuccess).toBe(true));
    expect(result.current.all.data?.data.map(u => u.id)).toEqual(['a', 'b', 'c']);
    expect(result.current.first.data?.data.map(u => u.id)).toEqual(['a', 'b']);
    expect(result.current.first.data?.total).toBe(101);
    expect(pages.sort()).toEqual([1, 1, 2]);
  });

  it('requests only the searched ticket directory page and normalizes hidden emails', async () => {
    server.use(http.get('*/me/directory', ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(Object.fromEntries(query)).toMatchObject({ page: '3', limit: '50', search: 'Alex', forTicket: 'true' });
      return HttpResponse.json({ success: true, data: {
        data: [{ id: 'agent101', firstName: 'Alex', lastName: 'Lee', directoryLabel: 'Support' }],
        page: 3, limit: 50, totalPages: 10, total: 500,
      } });
    }));
    const { result } = renderHook(() => useUsers({
      forTicket: true, page: 3, limit: 50, search: 'Alex',
    }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.data[0]).toMatchObject({ email: '', directoryLabel: 'Support', id: 'agent101' });
    expect(result.current.data?.totalPages).toBe(10);
  });

  it('fails explicitly above the aggregate bound instead of returning a partial list', async () => {
    let requests = 0;
    server.use(http.get('*/users', () => {
      requests++;
      return HttpResponse.json({ success: true, data: { data: [], page: 1, limit: 100, totalPages: 51, total: 5001 } });
    }));
    const { result } = renderHook(() => useUsers(), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(requests).toBe(1);
    expect(result.current.error?.message).toContain('Narrow your search');
  });

  it('keeps onboarding count probes to one page', async () => {
    const pages: number[] = [];
    server.use(http.get('*/users', ({ request }) => {
      const query = new URL(request.url).searchParams;
      pages.push(Number(query.get('page')));
      return HttpResponse.json({ success: true, data: { data: [], page: 1, limit: 2, totalPages: 250, total: 500 } });
    }));
    const { result } = renderHook(() => useUsers({ limit: 2 }), { wrapper: createWrapper() });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(pages).toEqual([1]);
    expect(result.current.data?.total).toBe(500);
  });

  it('returns roles', async () => {
    server.use(
      http.get('*/roles', () =>
        HttpResponse.json({
          success: true,
          data: {
            data: [{ id: 'r1', name: 'Admin', isSystem: true }],
            total: 1,
            page: 1,
            limit: 200,
            totalPages: 1,
          },
        })
      )
    );

    const { result } = renderHook(() => useRoles(), {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.data[0].name).toBe('Admin');
  });
});
