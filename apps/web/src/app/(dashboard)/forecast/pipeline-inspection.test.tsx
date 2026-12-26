import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PipelineInspection } from './pipeline-inspection';

const api = vi.hoisted(() => ({ get:vi.fn(), post:vi.fn(), allowed:true }));
vi.mock('@/lib/api-client', () => ({apiClients:{ activities:api }}));
vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (select: (store: unknown) => unknown) => select({
    userId:'rep',permissions:[],hasPermission:()=>api.allowed,
  }),
}));
const baseline = { observedAt:'2020-01-01', amount:'20.123', status:'OPEN', expectedCloseDate:'2020-02-01', probability:50, currency:'KWD' };
const row = { ...baseline, baseline, ownerId:'rep', ownerChanged:false, id:'d', name:'Extended warranty', amount:'10.001' };
const show = () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><PipelineInspection tenant="tenant" user="rep" /></QueryClientProvider>);
  fireEvent.click(screen.getByText(/Inspect pipeline movement/));
};
beforeEach(() => {
  api.allowed=true;
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({data:{total:1,data:[row]}})));
});
afterEach(()=> { cleanup(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('explains the amount change and replays the same task after a lost response', async()=>{
  api.get.mockResolvedValue({data:[],total:0,totalPages:1});
  api.post.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({id:'task1',dealId:'d'});
  show();
  fireEvent.click(await screen.findByText('Forecast sample (1)'));
  expect(screen.getByText('KWD −10.122')).toBeTruthy();
  expect(screen.getByText(/2020-01-01 · 20.123 KWD/)).toBeTruthy();
  expect(api.get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Review follow-up'));
  fireEvent.click(await screen.findByText(/Create a task for tomorrow/));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Retry scheduling'));
  expect((await screen.findByText('View scheduled follow-up')).getAttribute('href')).toBe('/tasks?taskId=task1');
  expect(api.post.mock.calls[0]).toEqual(api.post.mock.calls[1]);
  expect(api.post).toHaveBeenCalledWith('/activities',expect.objectContaining({ownerId:'rep',dealId:'d',priority:'HIGH'}),
    {headers:{'Idempotency-Key':expect.any(String)}});
});
it('checks later task pages before offering creation',async()=>{
  api.get.mockResolvedValueOnce({data:[{id:'old'}],page:1,total:2,totalPages:2})
    .mockResolvedValueOnce({data:[{id:'later',status:'PLANNED',customFields:{priorityAction:'inspection/overdue'}}],page:2,total:2,totalPages:2});
  show();
  fireEvent.click(await screen.findByText('Review follow-up'));
  expect((await screen.findByText('View scheduled follow-up')).getAttribute('href')).toBe('/tasks?taskId=later');
  expect(api.post).not.toHaveBeenCalled();
});
it('keeps task controls hidden when the seller cannot create activities',async()=>{
  api.allowed=false;
  show();
  await screen.findByText('Extended warranty');
  expect(screen.queryByText('Review follow-up')).toBeNull();
  expect(api.get).not.toHaveBeenCalled();
});
