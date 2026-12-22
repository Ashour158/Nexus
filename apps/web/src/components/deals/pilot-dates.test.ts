import {it,expect} from 'vitest';
import {closeDateFor,matchesCloseDate} from './register-data';
it('uses actual dates for closed deals, including reporting date filters',()=>{
 const deal={status:'WON' as const,actualCloseDate:'2026-12-22',expectedCloseDate:'2027-01-05'};
 expect(closeDateFor(deal)).toBe(deal.actualCloseDate);
 expect(matchesCloseDate(deal,'2026-12-01','2026-12-31',false)).toBe(true);
 expect(closeDateFor({...deal,status:'OPEN'})).toBe(deal.expectedCloseDate);
 expect(closeDateFor({...deal,actualCloseDate:null})).toBeNull();
});