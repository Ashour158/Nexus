import { afterEach, expect, it, vi } from 'vitest';
import { workspaceTerms } from './workspace-terms';

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('shares navigation reads, keeps labels only and bounds freshness by identity and time', async () => {
  const read = vi.fn(async () => Response.json({data:{termDeals:' Orders ', permissions:['admin'], logoUrl:'private'}}));
  vi.stubGlobal('fetch', read);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const first = workspaceTerms('t','a');
  expect(workspaceTerms('t','a')).toBe(first);
  expect(await first).toEqual({termDeals:'Orders'});
  await workspaceTerms('t','a');
  expect(read).toHaveBeenCalledTimes(1);
  vi.mocked(Date.now).mockReturnValue(now+20001);
  await workspaceTerms('t','a');
  await workspaceTerms('t','b');
  await workspaceTerms('other','b');
  expect(read).toHaveBeenCalledTimes(4);
});

it('refreshes once per change and discards late replies', async () => {
  let release!: (r: Response) => void;
  const read = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => {release=resolve;}))
    .mockResolvedValueOnce(Response.json({data:{termDeals:'Updated'}}));
  vi.stubGlobal('fetch',read);
  const old = workspaceTerms('t','a');
  const change = new Event('nexus-navigation');
  const next = workspaceTerms('t','a',change);
  expect(workspaceTerms('t','a',change)).toBe(next);
  expect(await next).toEqual({termDeals:'Updated'});
  release(Response.json({data:{termDeals:'Old'}}));
  expect(await old).toEqual({});
  expect(await workspaceTerms('t','a')).toEqual({termDeals:'Updated'});
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not cache failed lookups', async () => {
  const read = vi.fn().mockResolvedValueOnce(new Response(null,{status:429}))
    .mockResolvedValueOnce(Response.json({data:{termDeals:'Recovered'}}));
  vi.stubGlobal('fetch',read);
  expect(await workspaceTerms('t','u')).toEqual({});
  expect(await workspaceTerms('t','u')).toEqual({termDeals:'Recovered'});
});
