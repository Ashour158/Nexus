import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CompleteActivityDialog } from './CompleteActivityDialog';
import { RecordTimeline } from './RecordTimeline';
import { TaskSchedule, nextAction } from './TaskSchedule';
import { NavigationLocale } from '@/components/layout/navigation-locale';

const api = vi.hoisted(() => ({post:vi.fn(), patch:vi.fn()}));
vi.mock('@/lib/api-client', () => ({ apiClients: {activities:api} }));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
const task = { id:'current', type:'TASK', subject:'Review agreement', dueDate:null, status:'PLANNED',
  priority:'NORMAL', updatedAt:'2026-12-01T09:00:00.000Z' };
const clock = new Date('2026-12-10T10:35:14.123Z');

it('prefers overdue work, then urgency, and skips cancelled, complete and current rows', () => {
  const later = {...task, priority:'URGENT', id:'later', dueDate:'2026-12-14'};
  const ready = {...task, id:'today', dueDate:'2026-12-09'};
  const rows = [task,later,ready,{...ready, priority:'HIGH',id:'urgent'},
    {...ready, status:'CANCELLED', priority:'URGENT'}, {...ready, status:'COMPLETED', priority:'URGENT'}];
  expect(nextAction(rows,'current',clock.getTime())?.id).toBe('urgent');
  expect(nextAction(rows,'urgent',clock.getTime())?.id).toBe('today');
  expect(nextAction([task],'current',clock.getTime())).toBeUndefined();
});

it('keeps the exact timestamp and observed version on a lost response', async () => {
  api.patch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({});
  const saved = vi.fn();
  render(<QueryClientProvider client={new QueryClient()}>
    <TaskSchedule task={task} disabled={false} onSaved={saved} setBusy={() => {}} now={clock} />
  </QueryClientProvider>);
  fireEvent.click(screen.getByRole('button',{name:'+60 min'}));
  await screen.findByRole('alert');
  expect(saved).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Reschedule'}));
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  expect(api.patch.mock.calls[0]).toEqual(api.patch.mock.calls[1]);
  expect(api.patch).toHaveBeenCalledWith('/activities/current/reschedule',
    {dueDate:'2026-12-10T11:35:14.123Z'}, {headers: {'If-Match':'"' + task.updatedAt + '"'}});
});

it('requires a disposition and excludes callback creation without permission', async () => {
  const close = vi.fn();
  api.post.mockResolvedValueOnce({});
  render(<QueryClientProvider client={new QueryClient()}>
    <CompleteActivityDialog activity={task} canCreate={false} onClose={close} />
  </QueryClientProvider>);
  const finish = screen.getByRole('button',{name:'Complete'});
  fireEvent.click(finish);
  await screen.findByRole('alert');
  expect(api.post).not.toHaveBeenCalled();
  expect(screen.getByRole('option',{name:'Customer requested a callback'})).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Task outcome'),{target:{value:'NO_ANSWER'}});
  fireEvent.click(finish);
  await waitFor(() => expect(close).toHaveBeenCalledWith('NO_ANSWER'));
  expect(api.post).toHaveBeenCalledWith('/activities/current/complete',{outcome:'NO_ANSWER',followUp:undefined});
});

it('displays a localized outcome only on completed timeline activities', async () => {
  vi.stubGlobal('fetch',vi.fn(async () => Response.json({data:[]})));
  const row = {...task, at:clock.toISOString(), outcome:'CONNECTED'};
  render(<QueryClientProvider client={new QueryClient()}><NavigationLocale.Provider value="ar">
    <RecordTimeline objectType="deal" objectId="one" activities={[row,{...row,id:'done',status:'COMPLETED'}]} />
  </NavigationLocale.Provider></QueryClientProvider>);
  expect(await screen.findAllByText('تم التواصل مع العميل')).toHaveLength(1);
  expect(screen.queryByText('CONNECTED')).toBeNull();
});
