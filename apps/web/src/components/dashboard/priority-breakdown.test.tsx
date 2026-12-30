import {expect,it,vi} from 'vitest';
import {render,screen,fireEvent} from '@testing-library/react';
import {matchesPriority,PriorityBreakdown} from './priority-breakdown';
vi.mock('@/components/layout/navigation-locale',()=>({useWorkspaceLabel:()=> (name:string)=>name}));
it('uses the same boundaries for priority totals and drill-down including a narrowed search',()=>{
  const items=[4,3,2,1,0].map((rank,i)=>({rank,title:'Case '+i,action:'Call',href:'/case/'+i,reason:i===0?'Past due':'Review'}));
  expect(items.filter(r=>matchesPriority(r,3,'past DUE'))).toHaveLength(1);
  expect(items.filter(r=>matchesPriority(r,1,''))).toHaveLength(2);
  const change=vi.fn();
  render(<PriorityBreakdown items={items} value={0} change={change}/>);
  fireEvent.click(screen.getByRole('button',{name:/Needs attention.*2/}));
  expect(change).toHaveBeenCalledWith(3);
  expect(screen.getByRole('button',{name:/All priorities.*5/}).getAttribute('aria-pressed')).toBe('true');
});
