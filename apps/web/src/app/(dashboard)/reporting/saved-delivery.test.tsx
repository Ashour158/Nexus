import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {SavedDelivery} from './saved-delivery';
const session=vi.hoisted(()=>({accessToken:null,userId:'owner',email:'user@example.test',hasPermission:()=>true}));
vi.mock('@/stores/auth.store',()=>({useAuthStore:()=>session}));
afterEach(()=>{vi.unstubAllGlobals();});
it('shows schedule management only for an owned supported report',()=>{
 const view=render(<SavedDelivery report={{id:'1',ownerId:'different'}}/>);
 expect(view.container.childElementCount).toBe(0);
 view.rerender(<SavedDelivery report={{id:'2',ownerId:'owner',objectType:'custom:abc'}}/>);
 expect(view.container.childElementCount).toBe(0);
});
it('creates a weekly delivery with a cookie session, surfaces failures and removes with confirmation',async()=>{
 const send=vi.fn().mockResolvedValueOnce(Response.json({data:[]})).mockResolvedValueOnce(Response.json({success:true}))
  .mockResolvedValueOnce(Response.json({data:[{id:'s1',recipients:[session.email],cron:'0 8 * * 1',format:'xlsx',isActive:true,
   nextRunAt:'2027-04-01T08:00:00Z',lastError:'Check verified access'}]}))
  .mockResolvedValueOnce(Response.json({success:true})).mockResolvedValueOnce(Response.json({data:[]}));
 vi.stubGlobal('fetch',send);
 render(<SavedDelivery report={{id:'mine',ownerId:'owner',objectType:'deals'}}/>);
 fireEvent.click(screen.getByText('Schedule email delivery'));
 fireEvent.click(await screen.findByText('Add schedule'));
 expect(await screen.findByRole('alert')).toHaveTextContent('Check verified access');
 expect(JSON.parse(send.mock.calls[1][1].body)).toEqual({cronExpr:'0 8 * * 1',format:'xlsx',recipients:[session.email]});
 expect(send.mock.calls[1][1].headers).not.toHaveProperty('Authorization');
 fireEvent.click(screen.getByText('Remove'));
 expect(send).toHaveBeenCalledTimes(3);
 fireEvent.click(screen.getByText('Confirm removal'));
 await waitFor(()=>expect(send).toHaveBeenCalledTimes(5));
 expect(send.mock.calls[3][0]).toBe('/api/reporting/saved-reports/schedules/s1');
 expect(send.mock.calls[3][1].method).toBe('DELETE');
});
