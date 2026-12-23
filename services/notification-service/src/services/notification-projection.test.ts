import {it,expect} from 'vitest';
import {safeNotification} from './notifications.service.js';

it.each(['DEAL_CREATED','deal.won'])('keeps the link but clears historical %s values',type=>{
  const row = safeNotification({type,title:'Deal',body:'Deal for 476123 USD.',metadata:{amount:476123},actionUrl:'/deals/one'} as never);
  expect(JSON.stringify(row)).not.toContain('476123');
  expect(row.actionUrl).toBe('/deals/one');
});
