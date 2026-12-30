'use client';

import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import type { Priority } from './workspace-model';

export function matchesPriority(item:Priority, rank:number, search:string) {
  const matches = !rank || (rank===3 || rank===4 ? item.rank>=rank : rank===2 ? item.rank===2 : item.rank<2);
  return matches && (!search.trim() ||
    [item.title,item.reason,item.action,item.detail].join(' ').toLocaleLowerCase().includes(search.toLocaleLowerCase().trim()));
}

const buckets = [
  [0,'All priorities','bg-slate-500'],
  [3,'Needs attention','bg-rose-600'],
  [2,'Follow up','bg-amber-600'],
  [1,'Routine','bg-teal-600'],
] as const;

export function PriorityBreakdown({items,value,change}:{
  items:Priority[];value:number;change:(filter:number)=>void;
}) {
  const label=useWorkspaceLabel();
  return <div role="group" aria-label={label('Priorities in this list')}
    className="mb-4 grid grid-cols-2 divide-x divide-outline-variant overflow-hidden rounded-md border border-outline-variant md:grid-cols-4">
    {buckets.map(([rank,name,color])=>{
      const count=items.filter(row=>matchesPriority(row,rank,'')).length;
      return <button type="button" key={rank} aria-label={label(name)+', '+count} aria-pressed={value===rank} onClick={()=>change(value===rank?0:rank)}
        className="min-w-0 px-4 py-3 text-start hover:bg-surface-container-low focus-visible:outline-offset-[-3px] aria-pressed:bg-primary-container aria-pressed:text-on-primary-container">
        <span className="flex flex-wrap items-baseline justify-between gap-1 text-sm">{label(name)}
          <strong className="text-lg font-semibold tabular-nums">{count}</strong></span>
        <span aria-hidden="true" className="mt-2 block h-1 overflow-hidden rounded bg-surface-container-highest">
          <span className={'block h-full rounded '+color} style={{width:(items.length?100*count/items.length:0)+'%'}}/>
        </span>
      </button>;
    })}
  </div>;
}
