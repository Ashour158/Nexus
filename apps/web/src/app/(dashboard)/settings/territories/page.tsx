'use client';

import { useEffect, useState } from 'react';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { Globe2, Plus, Trash2 } from 'lucide-react';
import { notify } from '@/lib/toast';
import { useBff, useBffList, type ListState } from '@/lib/use-bff';
import {
  Pill,
  PrimaryButton,
  SetupHeader,
  SetupInput,
  SetupPanel,
  SetupSelect,
  SetupTableCard,
} from '@/components/settings/setup-ui';

interface Territory {
  id: string;
  name: string;
  type: string;
  priority: number;
  isDefault: boolean;
  parentId?: string | null;
  ownerIds?: string[];
  rules?: {field:string;operator:string;value:string}[];
}
interface TreeNode extends Territory {
  children?: TreeNode[];
}

const TYPES = ['GEOGRAPHIC', 'INDUSTRY', 'ACCOUNT_SIZE', 'CUSTOM'];

function TreeList({ nodes, depth = 0 }: { nodes: TreeNode[]; depth?: number }) {
  return (
    <ul className={depth === 0 ? 'space-y-1' : 'mt-1 space-y-1'}>
      {nodes.map((n) => (
        <li key={n.id}>
          <div
            className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-on-surface"
            style={{ paddingInlineStart: `${depth * 16 + 8}px` }}
          >
            <span className="font-medium">{n.name}</span>
            <Pill tone="neutral">{n.type}</Pill>
            {n.isDefault ? <Pill tone="success">Default</Pill> : null}
          </div>
          {n.children && n.children.length > 0 ? <TreeList nodes={n.children} depth={depth + 1} /> : null}
        </li>
      ))}
    </ul>
  );
}

export default function TerritoriesPage() {
  const { get, post, patch, del } = useBff();
  const { rows, state, reload } = useBffList<Territory>('/bff/territory/territories');

  const [tree, setTree] = useState<TreeNode[]>([]);
  const [treeState, setTreeState] = useState<ListState>('loading');
  const [name, setName] = useState('');
  const [type, setType] = useState('GEOGRAPHIC');
  const [priority, setPriority] = useState(0);
  const [editing,edit]=useState('');
  const [parentId,parent]=useState('');
  const [owners,assign]=useState<string[]>([]);
  const [geo,define]=useState<Record<string,string>>({});
  const [extra,keep]=useState<NonNullable<Territory['rules']>>([]);
  const [search,find]=useState('');
  const staff=useUsers({limit:100});
  const writable=useAuthStore(state=>state.hasPermission('settings:update'));
  const fields=['country','region','city','postalCode'];
  function clear() {
    edit('');parent('');assign([]);define({});keep([]);setName('');setPriority(0);setType('GEOGRAPHIC');find('');
  }
  async function select(id:string) {
    setSaving(true);
    const response=await get<Territory>('/bff/territory/territories/'+encodeURIComponent(id));
    setSaving(false);
    const t=response.data;
    if(!response.ok || !t || !Array.isArray(t.rules) || !Array.isArray(t.ownerIds))return notify.error('Cannot load territory details.');
    const known:Record<string,string>={};
    const other=t.rules.filter(rule=>{
      if(t.type!=='GEOGRAPHIC'||!fields.includes(rule.field)||rule.operator!=='eq'||known[rule.field]!=null)return true;
      known[rule.field]=rule.value;
      return false;
    });
    edit(t.id);parent(t.parentId??'');assign(t.ownerIds);define(known);keep(other);
    setName(t.name);setType(t.type);setPriority(t.priority);
    window.scrollTo({top:0,behavior:'smooth'});
  }
  const [saving, setSaving] = useState(false);

  const loadTree = async () => {
    const res = await get<TreeNode[]>('/bff/territory/territories/tree');
    if (res.forbidden) {
      setTree([]);
      setTreeState('forbidden');
      return;
    }
    if (!res.ok) {
      setTree([]);
      setTreeState('error');
      return;
    }
    const nodes = Array.isArray(res.data) ? res.data : [];
    setTree(nodes);
    setTreeState(nodes.length === 0 ? 'empty' : 'ready');
  };
  useEffect(() => {
    void loadTree();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const create = async () => {
    if (!name.trim()) return notify.error('Enter a territory name');
    setSaving(true);
    const rules=type==='GEOGRAPHIC'?fields.filter(field=>geo[field]?.trim()).map(field=>({field,operator:'eq',value:geo[field]!.trim()})):[];
    if(type==='GEOGRAPHIC' && !rules.length && !extra.length){
      setSaving(false);return notify.error('Specify at least one geographic boundary.');
    }
    const save=editing?patch:post;
    const res = await save('/bff/territory/territories'+(editing?'/'+encodeURIComponent(editing):''), {
      name: name.trim(),
      type,
      priority: Number(priority) || 0,
      parentId:parentId||null,
      ownerIds:owners,
      rules:[...extra,...rules],
    });
    setSaving(false);
    if (!res.ok) return notify.error('Failed to create territory', res.error);
    notify.success(editing?'Territory updated':'Territory created');
    clear();
    void reload();
    void loadTree();
  };

  const remove = async (id: string) => {
    const res = await del(`/bff/territory/territories/${id}`);
    if (!res.ok) return notify.error('Failed to delete territory', res.error);
    notify.success('Territory deleted');
    void reload();
    void loadTree();
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <SetupHeader
        icon={Globe2}
        title="Territories"
        description="Segment accounts and route records by geography, industry, size, or custom rules. Territories can nest to form a roll-up hierarchy."
        onRefresh={() => {
          void reload();
          void loadTree();
        }}
      />

       {writable && <SetupPanel title={editing?'Edit territory':'New territory'}>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <SetupInput label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. EMEA" />
          <SetupSelect label="Type" value={type} onChange={(e) => setType(e.target.value)}>
            {TYPES.map((t) => (
              <option key={t} value={t}>
                {t.replace(/_/g, ' ')}
              </option>
            ))}
          </SetupSelect>
          <SetupInput
            label="Priority"
            type="number"
            value={priority}
            onChange={(e) => setPriority(Number.parseInt(e.target.value, 10) || 0)}
            hint="Higher priority wins when a record matches multiple territories."
          />
        </div>
        <label className="block text-sm">Parent territory
          <select className="block w-full rounded border p-2" value={parentId} onChange={e=>parent(e.target.value)}>
            <option value="">No parent</option>
            {rows.filter(t=>t.id!==editing).map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
        {type==='GEOGRAPHIC' && <fieldset>
          <legend className="font-semibold">Geographic boundaries</legend>
          <p className="text-sm">Match all supplied fields exactly as stored on customer records. The parent groups territories and does not supply its rules.</p>
          <div className="grid grid-cols-2 gap-3">{fields.map((field,i)=>
            <SetupInput key={field} label={['Country','State or governorate','City','Postal code'][i]!} value={geo[field]??''}
              onChange={e=>define({...geo,[field]:e.target.value})}/>)}</div>
        </fieldset>}
        {extra.length>0 && <p>{extra.length} additional routing rules will be preserved.</p>}
        <fieldset>
          <legend className="font-semibold">Routing owners ({owners.length})</legend>
          <p className="text-sm">New records rotate between selected employees. Changing owners does not transfer existing customers.</p>
          <input aria-label="Search routing owners" placeholder="Search staff" className="border p-2 rounded w-full" value={search} onChange={e=>find(e.target.value)}/>
          {staff.isError && <p role="alert">Staff directory unavailable. <button onClick={()=>void staff.refetch()}>Retry</button></p>}
          <div className="max-h-44 overflow-y-auto">
            {(staff.data?.data??[]).filter(u=>u.isActive&&!u.identitySyncPending&&[u.firstName,u.lastName,u.email].join(' ').toLowerCase().includes(search.trim().toLowerCase())).map(u=>
              <label className="flex items-center gap-2 py-1" key={u.id}><input type="checkbox" checked={owners.includes(u.id)}
                onChange={e=>assign(e.target.checked?[...owners,u.id]:owners.filter(id=>id!==u.id))}/>{u.firstName} {u.lastName} · {u.email}</label>)}
          </div>
          {owners.length>0 && <button className="underline text-sm" onClick={()=>assign([])}>Clear selection</button>}
        </fieldset>
        <div className="flex justify-end gap-3">
          {editing && <button type="button" onClick={clear}>Cancel</button>}
          <PrimaryButton onClick={create} disabled={saving || !name.trim()}>
            <Plus className="h-4 w-4" aria-hidden /> {saving ? 'Saving…' : editing?'Save changes':'Add territory'}
          </PrimaryButton>
        </div>
      </SetupPanel>}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <SetupTableCard
          state={state}
          isEmpty={rows.length === 0}
          emptyIcon={Globe2}
          emptyTitle="No territories yet"
          emptyHint="Create a territory to segment and route your accounts."
        >
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-outline-variant bg-surface-container-low text-xs uppercase text-on-surface-variant">
                <th className="px-5 py-3 text-start font-medium">Territory</th>
                <th className="px-5 py-3 text-start font-medium">Type</th>
                <th className="px-5 py-3 text-end font-medium">Priority</th>
                <th className="w-16 px-5 py-3 text-start font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((t, i) => (
                <tr key={t.id} className={`border-b border-outline-variant ${i % 2 === 0 ? '' : 'bg-surface-container-low/50'}`}>
                  <td className="px-5 py-3 font-medium text-on-surface">{t.name}</td>
                  <td className="px-5 py-3 text-on-surface-variant">{t.type.replace(/_/g, ' ')}</td>
                  <td className="px-5 py-3 text-end text-on-surface-variant">{t.priority}</td>
                  <td className="px-5 py-3">
                    {writable && <><button
                      className="text-primary underline me-3" disabled={saving} onClick={()=>void select(t.id)}>Edit</button>
                    <button
                      onClick={() => remove(t.id)}
                      className="rounded p-1.5 text-on-surface-variant hover:bg-error-container hover:text-on-error-container focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      aria-label={`Delete ${t.name}`}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button></>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </SetupTableCard>

        <div className="rounded-xl border border-outline-variant bg-surface p-5">
          <h3 className="mb-3 text-sm font-semibold text-on-surface">Hierarchy</h3>
          {treeState === 'loading' ? (
            <p className="text-sm text-on-surface-variant">Loading…</p>
          ) : treeState === 'forbidden' ? (
            <p className="text-sm text-on-surface-variant">
              You don&apos;t have permission to view the territory hierarchy.
            </p>
          ) : treeState === 'error' ? (
            <p className="text-sm text-on-surface-variant">Couldn&apos;t load the hierarchy. Refresh to try again.</p>
          ) : tree.length === 0 ? (
            <p className="text-sm text-on-surface-variant">No hierarchy to show yet.</p>
          ) : (
            <TreeList nodes={tree} />
          )}
        </div>
      </div>
    </div>
  );
}
