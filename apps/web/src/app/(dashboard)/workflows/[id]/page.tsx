'use client';
import { deliveryNodes, WorkflowFields } from '@/components/workflow-fields';
import { usePipelines } from '@/hooks/use-pipelines';
import { ModuleGate } from '@/components/layout/module-gate';
import { accessDenied } from '@/lib/access-denied';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useAuthStore } from '@/stores/auth.store';

import { useUsers } from '@/hooks/use-users';
import { memberLabel } from '@/lib/member-label';

import { useParams, useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Bell,
  Clock,
  Download,
  GitBranch,
  Globe,
  LayoutGrid,
  Mail,
  Play,
  Plus,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { apiClients } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useUiStore } from '@/stores/ui.store';

type NodeType =
  | 'TRIGGER'
  | 'CONDITION'
  | 'WAIT'
  | 'ACTION'
  | 'EMAIL'
  | 'WEBHOOK'
  | 'SET_FIELD'
  | 'CREATE_ACTIVITY'
  | 'CREATE_TASK'
  | 'ASSIGN'
  | 'NOTIFY'
  | 'FORK'
  | 'JOIN'
  | 'END'
  | 'APPROVAL_REQUEST'
  | 'VALIDATION_RULE'
  | 'SLA_CHECK';

interface NodePos {
  x: number;
  y: number;
}

interface WorkflowNode {
  id: string;
  type: NodeType;
  config?: Record<string, unknown>;
}

interface WorkflowEdge {
  from: string;
  to: string;
  condition?: string;
}

interface Workflow {
  id: string;
  name: string;
  description?: string;
  trigger: string;
  isActive: boolean;
  triggerConditions?: Record<string, unknown>;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

interface NodePaletteItem {
  type: NodeType;
  label: string;
  category: 'Triggers' | 'Flow & Logic' | 'Messaging & Reminders' | 'CRM Actions' | 'Integrations & Governance';
  description: string;
  defaultConfig: Record<string, unknown>;
  badgeColor: string;
}

const NODE_PALETTE: NodePaletteItem[] = [
  { type: 'TRIGGER', label: 'Event Trigger', category: 'Triggers', description: 'Starts flow on a CRM/Finance/Webhook event', defaultConfig: { event: 'deal.created' }, badgeColor: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/40' },
  { type: 'CONDITION', label: 'IF / Branch', category: 'Flow & Logic', description: 'Split execution into True / False branches', defaultConfig: { field: 'amount', operator: 'gt', value: 10000 }, badgeColor: 'bg-amber-500/15 text-amber-700 border-amber-500/40' },
  { type: 'WAIT', label: 'Wait / Delay', category: 'Flow & Logic', description: 'Pause flow for minutes, hours, or days', defaultConfig: { duration: 24, unit: 'hours' }, badgeColor: 'bg-slate-500/15 text-slate-700 border-slate-500/40' },
  { type: 'FORK', label: 'Parallel Fork', category: 'Flow & Logic', description: 'Run multiple branches concurrently', defaultConfig: {}, badgeColor: 'bg-teal-500/15 text-teal-700 border-teal-500/40' },
  { type: 'JOIN', label: 'Merge / Join', category: 'Flow & Logic', description: 'Wait for parallel branches to converge', defaultConfig: {}, badgeColor: 'bg-indigo-500/15 text-indigo-700 border-indigo-500/40' },
  { type: 'END', label: 'Stop / End', category: 'Flow & Logic', description: 'Explicitly terminate this branch', defaultConfig: {}, badgeColor: 'bg-rose-500/15 text-rose-700 border-rose-500/40' },
  { type: 'EMAIL', label: 'Send Email', category: 'Messaging & Reminders', description: 'Send templated or custom email', defaultConfig: { to: '{{trigger.contactEmail}}', subject: 'Update on {{trigger.dealName}}', body: 'Hello {{trigger.contactName}},' }, badgeColor: 'bg-blue-500/15 text-blue-700 border-blue-500/40' },
  { type: 'NOTIFY', label: 'Notify / Reminder', category: 'Messaging & Reminders', description: 'Send an in-app reminder', defaultConfig: { channel: 'IN_APP', recipient: '{{trigger.ownerId}}', message: 'Reminder: {{trigger.title}}' }, badgeColor: 'bg-violet-500/15 text-violet-700 border-violet-500/40' },
  { type: 'SET_FIELD', label: 'Update Field', category: 'CRM Actions', description: 'Set a field value on the target record', defaultConfig: { field: 'status', value: 'QUALIFIED' }, badgeColor: 'bg-cyan-500/15 text-cyan-700 border-cyan-500/40' },
  { type: 'CREATE_TASK', label: 'Create Task', category: 'CRM Actions', description: 'Assign a follow-up task with due offset', defaultConfig: { title: 'Follow up with {{trigger.contactName}}', dueInHours: 24 }, badgeColor: 'bg-sky-500/15 text-sky-700 border-sky-500/40' },
  { type: 'CREATE_ACTIVITY', label: 'Log Activity', category: 'CRM Actions', description: 'Log a call, meeting, or timeline note', defaultConfig: { activityType: 'CALL', summary: 'Automated check-in' }, badgeColor: 'bg-sky-500/15 text-sky-700 border-sky-500/40' },
  { type: 'ASSIGN', label: 'Assign Owner', category: 'CRM Actions', description: 'Route record to user, team, or round-robin', defaultConfig: { strategy: 'round_robin', teamId: '' }, badgeColor: 'bg-orange-500/15 text-orange-700 border-orange-500/40' },
  { type: 'ACTION', label: 'Custom Action', category: 'CRM Actions', description: 'Invoke an internal CRM/Finance command', defaultConfig: { action: 'quote.send' }, badgeColor: 'bg-blue-500/15 text-blue-700 border-blue-500/40' },
  { type: 'WEBHOOK', label: 'HTTP / Webhook', category: 'Integrations & Governance', description: 'Call any external REST API or n8n/Zapier hook', defaultConfig: { method: 'POST', url: 'https://hooks.example.com/nexus', headers: '{}', body: '{"dealId":"{{trigger.dealId}}"}' }, badgeColor: 'bg-fuchsia-500/15 text-fuchsia-700 border-fuchsia-500/40' },
  { type: 'APPROVAL_REQUEST', label: 'Approval Gate', category: 'Integrations & Governance', description: 'Pause & route to approver (approved/rejected)', defaultConfig: { policyKey: 'discount_approval', approverRole: 'FINANCE_MANAGER' }, badgeColor: 'bg-amber-500/15 text-amber-700 border-amber-500/40' },
  { type: 'VALIDATION_RULE', label: 'Validation Check', category: 'Integrations & Governance', description: 'Branch on valid / invalid record state', defaultConfig: { ruleName: 'require_po_number' }, badgeColor: 'bg-emerald-500/15 text-emerald-700 border-emerald-500/40' },
  { type: 'SLA_CHECK', label: 'SLA Timer Check', category: 'Integrations & Governance', description: 'Branch on breached / within SLA', defaultConfig: { entityType: 'ticket' }, badgeColor: 'bg-rose-500/15 text-rose-700 border-rose-500/40' },
];

const PALETTE_BY_TYPE = new Map(NODE_PALETTE.map((n) => [n.type, n]));

const TRIGGER_EVENTS = [
  'deal.created',
  'deal.stage_changed',
  'deal.won',
  'deal.lost',
  'lead.created',
  'lead.qualified',
  'quote.sent',
  'quote.expiring',
  'invoice.created',
  'invoice.overdue',
  'payment.received',
  'ticket.created',
  'ticket.sla.breached',
  'ticket.resolved',
  'ticket.closed',
  'approval.request.created',
  'approval.request.approved',
  'approval.request.rejected',
  'schedule',
  'schedule.cron',
  'quote.accepted',
  'quote.rejected',
  'quote.expired',
  'activity.created',
  'activity.completed',
  'invoice.paid',
  'lead.converted',
  'contact.created',
  'account.created',
];

const EXPRESSION_CHIPS = [
  '{{trigger.dealId}}',
  '{{trigger.dealName}}',
  '{{trigger.amount}}',
  '{{trigger.contactEmail}}',
  '{{trigger.contactPhone}}',
  '{{trigger.ownerId}}',
  '{{trigger.invoiceNumber}}',
];

const NODE_BRANCHES: Partial<Record<NodeType, [string, string]>> = {
  CONDITION: ['true', 'false'],
  APPROVAL_REQUEST: ['approved', 'rejected'],
  VALIDATION_RULE: ['valid', 'invalid'],
  SLA_CHECK: ['breached', 'within'],
};

const NODE_WIDTH = 220;
const NODE_HEIGHT = 86;

function genId() {
  return `n_${Math.random().toString(36).slice(2, 9)}`;
}

function getPos(node: WorkflowNode, index: number): NodePos {
  const raw = node.config?._pos as Partial<NodePos> | undefined;
  if (raw && typeof raw.x === 'number' && typeof raw.y === 'number') {
    return { x: raw.x, y: raw.y };
  }
  return { x: 80 + (index % 4) * 280, y: 80 + Math.floor(index / 4) * 160 };
}

function autoLayoutNodes(nodes: WorkflowNode[], edges: WorkflowEdge[]): WorkflowNode[] {
  const depth = new Map<string, number>();
  const triggers = nodes.filter((n) => n.type === 'TRIGGER');
  const queue: string[] = triggers.length ? triggers.map((t) => t.id) : nodes[0] ? [nodes[0].id] : [];
  queue.forEach((id) => depth.set(id, 0));

  let cursor = 0;
  while (cursor < queue.length) {
    const id = queue[cursor++];
    const d = depth.get(id) ?? 0;
    for (const e of edges.filter((ed) => ed.from === id)) {
      if (!depth.has(e.to)) {
        depth.set(e.to, d + 1);
        queue.push(e.to);
      }
    }
  }

  const byCol = new Map<number, string[]>();
  for (const n of nodes) {
    const col = depth.get(n.id) ?? 0;
    const list = byCol.get(col) ?? [];
    list.push(n.id);
    byCol.set(col, list);
  }

  return nodes.map((n) => {
    const col = depth.get(n.id) ?? 0;
    const rowIdx = (byCol.get(col) ?? []).indexOf(n.id);
    return {
      ...n,
      config: {
        ...(n.config ?? {}),
        _pos: { x: 60 + col * 300, y: 70 + Math.max(0, rowIdx) * 145 },
      },
    };
  });
}

function edgeStroke(condition?: string): string {
  const c = (condition ?? '').toLowerCase();
  if (['true', 'approved', 'valid', 'within'].includes(c)) return '#10b981';
  if (['false', 'rejected', 'invalid', 'breached'].includes(c)) return '#ef4444';
  return '#64748b';
}

interface StarterBlueprint {
  name: string;
  trigger: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

const STARTER_BLUEPRINTS: StarterBlueprint[] = [
  {
    name: 'Quote Expiring → Owner notification and email',
    trigger: 'quote.expiring',
    nodes: [
      { id: 't1', type: 'TRIGGER', config: { event: 'quote.expiring', _pos: { x: 60, y: 120 } } },
      { id: 'n1', type: 'NOTIFY', config: { channel: 'IN_APP', recipient: '{{trigger.ownerId}}', message: 'Reminder: Quote {{trigger.quoteNumber}} expires at {{trigger.expiresAt}}.', _pos: { x: 360, y: 60 } } },
      { id: 'e1', type: 'EMAIL', config: { recipientIdField: 'ownerId', subject: 'Quote {{trigger.quoteNumber}} expires soon', body: 'Follow up with your buyer before {{trigger.expiresAt}}.', _pos: { x: 360, y: 200 } } },
      { id: 'tk1', type: 'CREATE_TASK', config: { title: 'Call prospect before quote expires', dueInHours: 4, _pos: { x: 660, y: 120 } } },
    ],
    edges: [
      { from: 't1', to: 'n1' },
      { from: 't1', to: 'e1' },
      { from: 'e1', to: 'tk1' },
    ],
  },
  {
    name: 'High-Value Deal → Approval + Webhook',
    trigger: 'deal.stage_changed',
    nodes: [
      { id: 't1', type: 'TRIGGER', config: { event: 'deal.stage_changed', _pos: { x: 60, y: 140 } } },
      { id: 'c1', type: 'CONDITION', config: { field: 'amount', operator: 'gt', value: 50000, _pos: { x: 350, y: 140 } } },
      { id: 'a1', type: 'APPROVAL_REQUEST', config: { policyKey: 'enterprise_deal_review', approverRole: 'VP_SALES', _pos: { x: 650, y: 60 } } },
      { id: 'w1', type: 'WEBHOOK', config: { method: 'POST', url: 'https://hooks.slack.com/services/example', body: '{"deal":"{{trigger.dealName}}"}', _pos: { x: 950, y: 60 } } },
      { id: 'end1', type: 'END', config: { _pos: { x: 650, y: 240 } } },
    ],
    edges: [
      { from: 't1', to: 'c1' },
      { from: 'c1', to: 'a1', condition: 'true' },
      { from: 'c1', to: 'end1', condition: 'false' },
      { from: 'a1', to: 'w1', condition: 'approved' },
      { from: 'a1', to: 'end1', condition: 'rejected' },
    ],
  },
  {
    name: 'Overdue Invoice → Escalation Chain',
    trigger: 'invoice.overdue',
    nodes: [
      { id: 't1', type: 'TRIGGER', config: { event: 'invoice.overdue', _pos: { x: 60, y: 120 } } },
      { id: 'e1', type: 'EMAIL', config: { to: '{{trigger.contactEmail}}', subject: 'Invoice {{trigger.invoiceNumber}} overdue', body: 'Please settle your balance.', _pos: { x: 350, y: 120 } } },
      { id: 'w1', type: 'WAIT', config: { duration: 48, unit: 'hours', _pos: { x: 640, y: 120 } } },
      { id: 'n1', type: 'NOTIFY', config: { channel: 'IN_APP', recipient: '{{trigger.ownerId}}', message: 'Escalate overdue invoice {{trigger.invoiceNumber}}', _pos: { x: 930, y: 120 } } },
    ],
    edges: [
      { from: 't1', to: 'e1' },
      { from: 'e1', to: 'w1' },
      { from: 'w1', to: 'n1' },
    ],
  },
];

function NotificationRecipient({value,onChange}: {value:string;onChange:(value:string)=>void}) {
  const [search,setSearch] = useState('');
  const people = useUsers({search, page:1, limit:50, isActive:true});
  return <span className="space-y-1">
    <Input aria-label="Search recipients" placeholder="Search by teammate name" value={search} onChange={e=>setSearch(e.target.value)}/>
    <select className="w-full rounded border p-2 text-sm" aria-label="Notification recipient"
      value={value} onChange={e=>onChange(e.target.value)}>
      <option value="{{trigger.ownerId}}">Record owner</option>
      {value !== '{{trigger.ownerId}}' && !people.data?.data?.some(user=>user.id===value) && <option value={value}>Saved recipient</option>}
      {people.data?.data?.map(user=><option key={user.id} value={user.id}>{memberLabel(user)}</option>)}
    </select>
    {people.isError && <span role="alert">Could not load eligible teammates.</span>}
  </span>;
}

export default function WorkflowCanvasPage(): JSX.Element {
  const { id } = useParams();
  return <ModuleGate path={id === 'new' ? '/workflows/new' : '/workflows'}><WorkflowCanvasPageContent /></ModuleGate>;
}

function WorkflowCanvasPageContent() {
  const params = useParams();
  const router = useRouter();
  const workflowId = params.id as string;
  const toast = useUiStore((s) => s.pushToast);
  const qc = useQueryClient();

  const isNew = workflowId === 'new';
  const canEdit = useAuthStore(s=>s.hasPermission(isNew ? 'workflows:create' : 'workflows:update'));
  const advanced=useAuthStore(s=>s.hasPermission('integrations:manage'));
  const canPreview = useAuthStore(s=>s.hasPermission('workflows:execute'));

  const workflowQuery = useQuery<Workflow>({
    queryKey: ['workflows', 'detail', workflowId],
    queryFn: () => apiClients.workflow.get<Workflow>(`/workflows/${workflowId}`),
    enabled: !isNew,
  });

  const [name, setName] = useState('New Automation Flow');
  const [description, setDescription] = useState('');
  const [trigger, setTrigger] = useState('deal.created');
  const [nodes, setNodes] = useState<WorkflowNode[]>([]);
  const [edges, setEdges] = useState<WorkflowEdge[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<{ id: string; condition?: string } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [paletteSearch, setPaletteSearch] = useState('');
  type Trace = { nodeId: string; type: string; detail: string }[];
  const [simTrace, setSimTrace] = useState<Trace>([]);
  const [triggerConditions, setTriggerConditions] = useState<Record<string, unknown>>({});
  const pipelines = usePipelines(trigger === 'deal.stage_changed');
  const stages = (pipelines.data ?? []).flatMap(p=>(p.stages??[]).map(stage=>({id:stage.id,label:p.name+' / '+stage.name})));
  const stageOptions = stages.map(s=><option key={s.id} value={s.id}>{s.label}</option>);
  const rules = Array.isArray(triggerConditions.rules) ? triggerConditions.rules : [];
  const stageRule = rules.find(r=>r?.field==='newStageId' && r.operator==='eq');
  const simple = (!rules.length || (rules.length===1 && !!stageRule)) && Object.keys(triggerConditions).every(k=>['rules','match'].includes(k));
  const [sample, setSample] = useState('{"amount": 120000}');
  const [summary, setSummary] = useState('');
  type Impact = { changedFields: string[]; coverage: string[]; entries: { name: string; group: string; matched: boolean; writes: string[]; warnings: string[] }[]; conflicts: string[] };
  const [impact, setImpact] = useState<Impact>();
  const [previewing, setPreviewing] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  type Snapshot = { id: string; version: number; trigger?: string; createdBy: string };
  const history = useQuery({
    queryKey: ['workflows', 'versions', workflowId],
    queryFn: () => apiClients.workflow.get<Snapshot[]>('/workflows/' + workflowId + '/versions'),
    enabled: historyOpen && !isNew,
  });
  const restore = useMutation({
    mutationFn: (id: string) => apiClients.workflow.post<Workflow>('/workflows/' + workflowId + '/rollback/' + id),
    onSuccess: (saved) => {
      setName(saved.name);
      setTrigger(saved.trigger);
      setTriggerConditions(saved.triggerConditions ?? {});
      setDescription(saved.description ?? '');
      setNodes(saved.nodes);
      setEdges(saved.edges);
      setSelectedNodeId(null);
      setHistoryOpen(false);
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      toast({ title: 'Restored workflow as a new version', variant: 'success' });
    },
    onError: (err: Error) => toast({ title: err.message || 'Could not restore this version', variant: 'error' }),
  });
  const previewRevision = useRef(0);
  useEffect(() => {
    previewRevision.current++;
    setImpact(undefined);
    setSimTrace([]);
    setSummary('');
  }, [nodes, edges, sample, triggerConditions, trigger]);

  const initializedRef = useRef(false);
  useEffect(() => {
    if (initializedRef.current) return;
    if (!isNew && workflowQuery.data) {
      initializedRef.current = true;
      setName(workflowQuery.data.name);
      setDescription(workflowQuery.data.description ?? '');
      setTrigger(workflowQuery.data.trigger);
      setTriggerConditions(workflowQuery.data.triggerConditions ?? {});
      const rawNodes = workflowQuery.data.nodes ?? [];
      const rawEdges = workflowQuery.data.edges ?? [];
      const needsLayout = rawNodes.some((n) => !n.config?._pos);
      setNodes(needsLayout ? autoLayoutNodes(rawNodes, rawEdges) : rawNodes);
      setEdges(rawEdges);
    } else if (isNew) {
      initializedRef.current = true;
      const tId = genId();
      setNodes([{ id: tId, type: 'TRIGGER', config: { event: 'deal.created', _pos: { x: 80, y: 140 } } }]);
      setEdges([]);
      setSelectedNodeId(tId);
    }
  }, [isNew, workflowQuery.data]);

  // Dragging state
  const dragRef = useRef<{ nodeId: string; startX: number; startY: number; origX: number; origY: number } | null>(null);

  const onNodePointerDown = (e: React.PointerEvent, node: WorkflowNode, idx: number) => {
    e.stopPropagation();
    setSelectedNodeId(node.id);
    if (connectingFrom && connectingFrom.id !== node.id) {
      // Complete wire connection
      const exists = edges.some(
        (ed) => ed.from === connectingFrom.id && ed.to === node.id && ed.condition === connectingFrom.condition
      );
      if (!exists) {
        setEdges((prev) => [...prev, { from: connectingFrom.id, to: node.id, ...(connectingFrom.condition ? { condition: connectingFrom.condition } : {}) }]);
      }
      setConnectingFrom(null);
      return;
    }
    const pos = getPos(node, idx);
    dragRef.current = { nodeId: node.id, startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
  };

  const onCanvasPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = (e.clientX - drag.startX) / zoom;
      const dy = (e.clientY - drag.startY) / zoom;
      const nx = Math.max(20, Math.round((drag.origX + dx) / 10) * 10);
      const ny = Math.max(20, Math.round((drag.origY + dy) / 10) * 10);
      setNodes((prev) =>
        prev.map((n) =>
          n.id === drag.nodeId ? { ...n, config: { ...(n.config ?? {}), _pos: { x: nx, y: ny } } } : n
        )
      );
    },
    [zoom]
  );

  const onCanvasPointerUp = useCallback(() => {
    dragRef.current = null;
  }, []);

  const addNode = (item: NodePaletteItem, connectFromSelected = true) => {
    const id = genId();
    const selIdx = nodes.findIndex((n) => n.id === selectedNodeId);
    const basePos = selIdx >= 0 ? getPos(nodes[selIdx], selIdx) : { x: 80, y: 120 };
    const newNode: WorkflowNode = {
      id,
      type: item.type,
      config: {
        ...item.defaultConfig,
        _pos: { x: basePos.x + 290, y: basePos.y + (nodes.length % 3) * 35 },
      },
    };
    setNodes((prev) => [...prev, newNode]);
    if (connectFromSelected && selectedNodeId) {
      const parent = nodes[selIdx];
      const branches = parent ? NODE_BRANCHES[parent.type] : undefined;
      let condition: string | undefined;
      if (branches) {
        const existingConds = new Set(edges.filter((e) => e.from === parent.id).map((e) => e.condition));
        condition = existingConds.has(branches[0]) ? branches[1] : branches[0];
      }
      setEdges((prev) => [...prev, { from: selectedNodeId, to: id, ...(condition ? { condition } : {}) }]);
    }
    setSelectedNodeId(id);
  };

  const deleteNode = (id: string) => {
    setNodes((prev) => prev.filter((n) => n.id !== id));
    setEdges((prev) => prev.filter((e) => e.from !== id && e.to !== id));
    if (selectedNodeId === id) setSelectedNodeId(null);
  };

  const updateSelectedConfig = (key: string, value: unknown) => {
    if (!selectedNodeId) return;
    setNodes((prev) =>
      prev.map((n) =>
        n.id === selectedNodeId ? { ...n, config: { ...(n.config ?? {}), [key]: value } } : n
      )
    );
    if (key === 'event' && typeof value === 'string') {
      const target = nodes.find((n) => n.id === selectedNodeId);
      if (target?.type === 'TRIGGER') {
        if (value !== trigger) {
          if (value === 'schedule' || value === 'schedule.cron') {
            setTriggerConditions({schedule:{intervalMinutes:15}});
          } else if (trigger === 'schedule' || trigger === 'schedule.cron' || (simple && stageRule)) {
            setTriggerConditions({});
          }
        }
        setTrigger(value);
      }
    }
  };

  const runDrySimulation = async () => {
    setPreviewing(true);
    setImpact(undefined);
    setSummary('');
    setSimTrace([]);
    const revision = previewRevision.current;
    try {
      const result = await apiClients.workflow.post<{ steps: Trace; reason: string; impact: Impact }>('/workflows/preview', {
        id: workflowQuery.data?.id, name, description, trigger, triggerConditions, nodes:deliveryNodes(nodes), edges, payload: JSON.parse(sample),
      });
      if (previewRevision.current === revision) {
        setSimTrace(result.steps);
        setImpact(result.impact);
        setSummary(result.reason);
      }
    } catch (error) {
      setSummary(error instanceof SyntaxError ? 'Enter a valid JSON object.' : (error as Error).message || 'Preview unavailable.');
    } finally {
      setPreviewing(false);
    }
  };

  const exportJson = () => {
    const payload = JSON.stringify({ name, description, trigger, triggerConditions, nodes, edges }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name.replace(/\s+/g, '_').toLowerCase()}.nexus-flow.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const importJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as Partial<Workflow>;
        if (parsed.name) setName(parsed.name);
        if (parsed.trigger) setTrigger(parsed.trigger);
        setTriggerConditions(parsed.triggerConditions ?? {});
        if (Array.isArray(parsed.nodes)) setNodes(parsed.nodes);
        if (Array.isArray(parsed.edges)) setEdges(parsed.edges);
        toast({ title: 'Imported workflow JSON', variant: 'success' });
      } catch {
        toast({ title: 'Invalid workflow JSON file', variant: 'error' });
      }
    };
    reader.readAsText(file);
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload = { name, description, trigger, triggerConditions, nodes:deliveryNodes(nodes), edges };
      if (isNew) {
        return apiClients.workflow.post<Workflow>('/workflows', payload);
      }
      return apiClients.workflow.patch<Workflow>(`/workflows/${workflowId}`, payload);
    },
    onSuccess: (saved) => {
      void qc.invalidateQueries({ queryKey: ['workflows'] });
      toast({ title: 'Automation workflow saved', variant: 'success' });
      if (isNew && saved?.id) {
        router.replace(`/workflows/${saved.id}`);
      }
    },
    onError: (err: Error) => {
      toast({ title: err.message || 'Failed to save workflow', variant: 'error' });
    },
  });

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId]
  );

  const filteredPalette = useMemo(() => {
    const q = paletteSearch.trim().toLowerCase();
    if (!q) return NODE_PALETTE;
    return NODE_PALETTE.filter(
      (p) =>
        p.label.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }, [paletteSearch]);

  const categories = ['Triggers', 'Flow & Logic', 'Messaging & Reminders', 'CRM Actions', 'Integrations & Governance'] as const;
  const simulatedIds = useMemo(() => new Set(simTrace.map((s) => s.nodeId)), [simTrace]);

  if (!isNew && accessDenied(workflowQuery.error)) return <PermissionDenied />;
  if (!isNew && workflowQuery.isError) {
    return <main role="alert" className="space-y-4 p-6">
      <h1 className="text-xl font-bold">Workflow unavailable</h1>
      <p>The workflow could not be loaded.</p>
      <button type="button" className="underline" onClick={()=>void workflowQuery.refetch()}>Retry</button>
      <button type="button" className="underline" onClick={() => router.push('/workflows')}>Back to workflows</button>
    </main>;
  }
  if (!isNew && workflowQuery.isLoading) {
    return (
      <div className="space-y-4 p-6">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-[520px] w-full rounded-2xl" />
      </div>
    );
  }

  return (
    <div className="flex min-h-[36rem] w-full min-w-0 max-w-full flex-col overflow-x-clip gap-3 lg:h-[calc(100dvh-5rem)]">
      <h1 className="sr-only">Workflow editor</h1>
      {/* Top Studio Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-outline-variant bg-surface px-4 py-2.5 shadow-sm">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => router.push('/workflows')}
            className="rounded-lg border border-outline-variant p-1.5 text-on-surface-variant hover:bg-surface-container-high"
            aria-label="Back to workflows"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="h-8 min-w-0 max-w-64 font-semibold"
            aria-label="Workflow name"
          />
          <span className="hidden rounded-full bg-primary-container px-2.5 py-0.5 text-[11px] font-semibold text-primary sm:inline-block">
            {nodes.length} nodes · {edges.length} links
          </span>
        </div>

        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-1.5">
          {/* Starter Blueprints */}
          <select
            aria-label="Load starter blueprint" style={{maxWidth:"100%"}}
            value=""
            onChange={(e) => {
              const bp = STARTER_BLUEPRINTS.find((b) => b.name === e.target.value);
              if (!bp) return;
              setName(bp.name);
              setTrigger(bp.trigger);
              setTriggerConditions({});
              setNodes(bp.nodes);
              setEdges(bp.edges);
              setSelectedNodeId(bp.nodes[0]?.id ?? null);
              setSimTrace([]);
              toast({ title: `Loaded blueprint: ${bp.name}`, variant: 'success' });
            }}
            className="h-8 rounded-lg border border-outline-variant bg-surface px-2 text-xs font-medium text-on-surface"
          >
            <option value="">✨ Load Blueprint…</option>
            {STARTER_BLUEPRINTS.map((bp) => (
              <option key={bp.name} value={bp.name}>{bp.name}</option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => setNodes((prev) => autoLayoutNodes(prev, edges))}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-outline-variant px-2.5 text-xs font-medium hover:bg-surface-container-high"
            title="Auto-arrange nodes"
          >
            <LayoutGrid className="h-3.5 w-3.5" /> Auto-Layout
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(1))))}
            className="h-8 rounded-lg border border-outline-variant px-2 hover:bg-surface-container-high"
            aria-label="Zoom out"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <span className="text-xs font-mono text-on-surface-variant">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(1.5, Number((z + 0.1).toFixed(1))))}
            className="h-8 rounded-lg border border-outline-variant px-2 hover:bg-surface-container-high"
            aria-label="Zoom in"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          {advanced && <><button
            type="button"
            onClick={exportJson}
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-outline-variant px-2 text-xs hover:bg-surface-container-high"
            title="Export JSON"
          >
            <Download className="h-3.5 w-3.5" />
          </button>
          <label
            className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-outline-variant px-2 text-xs hover:bg-surface-container-high"
            title="Import JSON"
          >
            <Upload className="h-3.5 w-3.5" />
            <input type="file" accept="application/json" onChange={importJson} className="hidden" />
          </label></>}
          {canPreview && <Button size="sm" variant="outline" onClick={() => setPreviewOpen(v => !v)}>
            <Play className="me-1 h-3.5 w-3.5" /> Graph preview
          </Button>}
          {!isNew && <Button size="sm" variant="outline" onClick={() => setHistoryOpen(v => !v)}>Versions</Button>}
          {canEdit && <Button size="sm" onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}>
            <Save className="me-1 h-3.5 w-3.5" /> {saveMutation.isPending ? 'Saving…' : 'Save Flow'}
          </Button>}
        </div>
      </header>

      {historyOpen && <section className="max-h-52 space-y-2 overflow-auto rounded-lg border border-outline-variant bg-surface p-3 text-sm">
        {canEdit && <p>Restoring replaces unsaved canvas edits. Earlier versions remain in history.</p>}
        {accessDenied(history.error) ? 'You do not have access to version history.' : history.isError ? 'Version history unavailable.' : history.isLoading ? 'Loading…' : !history.data?.length && 'No previous versions.'}
        {history.data?.map(v => <div key={v.id} className="flex items-center justify-between">
          <span>v{v.version} · {v.trigger ?? 'Legacy version without trigger'} · {v.createdBy}</span>
          {canEdit && <Button size="sm" disabled={!v.trigger || restore.isPending} onClick={() => {
            if (window.confirm('Restore version ' + v.version + ' and replace the live definition?')) restore.mutate(v.id);
          }}>Restore</Button>}
        </div>)}
      </section>}
      {canPreview && previewOpen && <section className="space-y-2 rounded-lg border border-outline-variant bg-surface p-3 text-sm">
        <fieldset><legend>Sample event for {trigger}</legend>
          {trigger==='deal.stage_changed' ? <label>Destination stage
            <select className="mx-2 rounded border p-2" value={(() => {try{return JSON.parse(sample)?.newStageId??'';}catch{return '';}})()}
              onChange={e=>setSample(JSON.stringify({newStageId:e.target.value}))}>
              <option value="">Choose stage</option>{stageOptions}
            </select></label> : <label>Sample amount
            <input type="number" step="any" className="mx-2 rounded border p-2"
              value={(() => {try{return JSON.parse(sample)?.amount??'';}catch{return '';}})()}
              onChange={e=>setSample(JSON.stringify(e.target.value?{amount:Number(e.target.value)}:{}))}/></label>}
          <p className="text-xs">Changing the sample above replaces the test event. Live records are unaffected.</p>
          {advanced && <details><summary>Developer tools</summary>
            <textarea aria-label="Sample event JSON" value={sample} rows={2} className="block w-full rounded border p-2 font-mono text-xs" onChange={e=>setSample(e.target.value)}/>
          </details>}
        </fieldset>
        <div className="flex items-center gap-3">
          <Button size="sm" onClick={runDrySimulation} disabled={previewing}>Preview path</Button>
          <span role="status">{summary || 'Checks conditions and supported actions. No records or messages are created.'}</span>
        </div>
        {impact && <div className="max-h-48 space-y-1 overflow-auto">
          <h3 className="font-semibold">Automation for {trigger}</h3>
          <p className="text-xs">Active rules and workflows run independently in creation order within each group. Fields include possible writes on conditional paths.</p>
          {!!impact.changedFields?.length && <p>Changed fields · {impact.changedFields.join(', ')}</p>}
          {impact.coverage?.map(line => <p key={line} className="text-xs">{line}</p>)}
          {impact.conflicts.length > 0 && <p role="alert" className="text-error">Multiple actions could change {impact.conflicts.join(', ')}.</p>}
          <ol className="list-inside list-decimal">{impact.entries.map((entry, i) =>
            <li key={i}>{entry.group} · {entry.name} · {entry.matched ? 'Matches' : 'Skipped'}
              {entry.writes.length > 0 && ' · ' + entry.writes.join(', ')} {entry.warnings.join(' ')}</li>)}</ol>
        </div>}
      </section>}

      {/* Main 3-Pane Studio */}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[12rem_minmax(24rem,55dvh)_20rem] gap-3 lg:grid-rows-[minmax(0,1fr)] lg:grid-cols-[250px_minmax(0,1fr)_310px]">
        {/* Left: Node Palette */}
        <aside className="flex flex-col overflow-hidden rounded-xl border border-outline-variant bg-surface shadow-sm">
          <div className="border-b border-outline-variant p-2.5">
            <Input
              value={paletteSearch}
              onChange={(e) => setPaletteSearch(e.target.value)}
              aria-label="Search nodes"
              placeholder="Search nodes…"
              className="h-8 text-xs"
            />
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-2.5">
            {categories.map((cat) => {
              const items = filteredPalette.filter((p) => p.category === cat);
              if (!items.length) return null;
              return (
                <div key={cat}>
                  <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-on-surface-variant">
                    {cat}
                  </div>
                  <div className="space-y-1">
                    {items.map((item) => (
                      <button
                        key={item.type}
                        type="button"
                        onClick={() => addNode(item)}
                        className="flex w-full items-center justify-between rounded-lg border border-outline-variant/70 bg-surface-container-low/40 px-2.5 py-2 text-left transition-colors hover:border-primary/50 hover:bg-primary-container/20"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-semibold text-on-surface">{item.label}</div>
                          <div className="truncate text-[10px] text-on-surface-variant">{item.description}</div>
                        </div>
                        <Plus className="ms-1.5 h-3.5 w-3.5 shrink-0 text-primary" />
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </aside>

        {/* Center: Interactive Node-Graph Canvas */}
        <section
          className="relative overflow-auto rounded-xl border border-outline-variant bg-surface-container-low/60 shadow-inner"
          style={{
            backgroundImage: 'radial-gradient(circle, rgba(148,163,184,0.35) 1px, transparent 1px)',
            backgroundSize: `${20 * zoom}px ${20 * zoom}px`,
          }}
          onPointerMove={onCanvasPointerMove}
          onPointerUp={onCanvasPointerUp}
          onPointerDown={() => {
            setConnectingFrom(null);
          }}
        >
          {connectingFrom && (
            <div className="sticky left-3 top-3 z-20 inline-flex items-center gap-2 rounded-full bg-primary px-3 py-1 text-xs font-semibold text-on-primary shadow">
              <Zap className="h-3.5 w-3.5" />
              Click any target node to connect {connectingFrom.condition ? `(${connectingFrom.condition})` : ''} · Click canvas to cancel
            </div>
          )}

          <div
            className="relative min-h-[720px] min-w-[1400px] origin-top-left"
            style={{ transform: `scale(${zoom})` }}
          >
            {/* SVG Bezier Connections */}
            <svg className="pointer-events-none absolute inset-0 h-full w-full">
              {edges.map((edge, idx) => {
                const fromIdx = nodes.findIndex((n) => n.id === edge.from);
                const toIdx = nodes.findIndex((n) => n.id === edge.to);
                if (fromIdx < 0 || toIdx < 0) return null;
                const p1 = getPos(nodes[fromIdx], fromIdx);
                const p2 = getPos(nodes[toIdx], toIdx);
                const x1 = p1.x + NODE_WIDTH;
                const y1 = p1.y + NODE_HEIGHT / 2;
                const x2 = p2.x;
                const y2 = p2.y + NODE_HEIGHT / 2;
                const dx = Math.max(60, Math.abs(x2 - x1) * 0.5);
                const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
                const stroke = edgeStroke(edge.condition);
                const midX = (x1 + x2) / 2;
                const midY = (y1 + y2) / 2;

                return (
                  <g key={`${edge.from}-${edge.to}-${idx}`} className="pointer-events-auto cursor-pointer" onPointerDown={(e) => { e.stopPropagation(); setEdges((prev) => prev.filter((_, i) => i !== idx)); }}>
                    <path d={d} fill="none" stroke={stroke} strokeWidth={2.5} />
                    <circle cx={x2} cy={y2} r={4} fill={stroke} />
                    {edge.condition && (
                      <g transform={`translate(${midX - 28}, ${midY - 11})`}>
                        <rect width={56} height={20} rx={10} fill="#0f172a" opacity={0.85} />
                        <text x={28} y={13} textAnchor="middle" fill="#fff" fontSize={10} fontWeight={600}>
                          {edge.condition}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>

            {/* Draggable Node Cards */}
            {nodes.map((node, idx) => {
              const pos = getPos(node, idx);
              const meta = PALETTE_BY_TYPE.get(node.type);
              const isSelected = selectedNodeId === node.id;
              const isSimulated = simulatedIds.has(node.id);
              const branches = NODE_BRANCHES[node.type];
              const subtitle =
                (node.config?.event as string) ||
                (node.config?.url as string) ||
                (node.config?.subject as string) ||
                (node.config?.channel as string) ||
                (node.config?.title as string) ||
                (node.config?.field ? `${node.config.field} ${node.config.operator ?? '='} ${node.config.value ?? ''}` : '') ||
                meta?.description ||
                node.type;

              return (
                <div
                  key={node.id}
                  onPointerDown={(e) => onNodePointerDown(e, node, idx)}
                  style={{ left: pos.x, top: pos.y, width: NODE_WIDTH, minHeight: NODE_HEIGHT }}
                  className={`absolute cursor-grab select-none rounded-xl border-2 bg-surface p-3 shadow-md transition-shadow active:cursor-grabbing ${
                    isSelected
                      ? 'border-primary ring-2 ring-primary/30'
                      : isSimulated
                        ? 'border-emerald-500'
                        : 'border-outline-variant hover:border-primary/50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase ${meta?.badgeColor ?? ''}`}>
                      {node.type === 'TRIGGER' && <Zap className="h-3 w-3" />}
                      {node.type === 'EMAIL' && <Mail className="h-3 w-3" />}
                      {node.type === 'NOTIFY' && <Bell className="h-3 w-3" />}
                      {node.type === 'WEBHOOK' && <Globe className="h-3 w-3" />}
                      {node.type === 'WAIT' && <Clock className="h-3 w-3" />}
                      {node.type === 'CONDITION' && <GitBranch className="h-3 w-3" />}
                      {node.type === 'APPROVAL_REQUEST' && <ShieldCheck className="h-3 w-3" />}
                      {meta?.label ?? node.type}
                    </span>
                    <div className="flex items-center gap-1">
                      {isSimulated && <Play aria-label="Preview path" className="h-3.5 w-3.5 text-primary" />}
                      {node.type !== 'TRIGGER' && (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteNode(node.id);
                          }}
                          className="rounded p-0.5 text-on-surface-variant hover:text-error"
                          aria-label="Delete node"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="mt-1.5 truncate text-xs text-on-surface-variant" title={subtitle}>
                    {subtitle}
                  </p>

                  {/* Output connection ports */}
                  <div className="mt-2 flex flex-wrap justify-end gap-1">
                    {branches ? (
                      branches.map((branch) => (
                        <button
                          key={branch}
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConnectingFrom({ id: node.id, condition: branch });
                          }}
                          className="rounded-full border border-outline-variant bg-surface-container-high px-2 py-0.5 text-[10px] font-semibold hover:border-primary hover:text-primary"
                        >
                          {branch} →
                        </button>
                      ))
                    ) : (
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConnectingFrom({ id: node.id });
                        }}
                        className="rounded-full border border-outline-variant bg-surface-container-high px-2 py-0.5 text-[10px] font-semibold hover:border-primary hover:text-primary"
                      >
                        Connect →
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Right: Node Inspector & Simulation Trace */}
        <aside className="flex flex-col overflow-hidden rounded-xl border border-outline-variant bg-surface shadow-sm">
          <div className="border-b border-outline-variant px-4 py-3 text-xs font-bold uppercase tracking-wider text-on-surface-variant">
            {selectedNode ? `Inspector · ${PALETTE_BY_TYPE.get(selectedNode.type)?.label ?? selectedNode.type}` : 'Inspector'}
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {!selectedNode ? (
              <p className="text-xs text-on-surface-variant">Click any node on the canvas to configure its parameters and expressions.</p>
            ) : (
              <>
                {selectedNode.type === 'TRIGGER' && (
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-semibold text-on-surface-variant">Trigger Event</span>
                    <select
                      value={String(selectedNode.config?.event ?? trigger)}
                      onChange={(e) => updateSelectedConfig('event', e.target.value)}
                      className="rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm"
                    >
                      {!TRIGGER_EVENTS.includes(trigger) && <option value={trigger} disabled>Existing trigger · {trigger}</option>}
                      {TRIGGER_EVENTS.map((ev) => (
                        <option key={ev} value={ev}>{ev}</option>
                      ))}
                    </select>
                  </label>
                )}

                {selectedNode.type === 'TRIGGER' && (trigger==='schedule' || trigger==='schedule.cron') &&
                  <TimerFields disabled={!canEdit} schedule={triggerConditions.schedule}
                    change={schedule=>setTriggerConditions(previous=>({...previous,schedule}))} />}
                {selectedNode.type === 'TRIGGER' && trigger==='deal.stage_changed' && (
                  simple ? <label className="block text-sm">Run when a deal enters
                    <select className="block w-full rounded border p-2" disabled={!canEdit || !stages.length}
                      value={String(stageRule?.value ?? '')} onChange={e=>{
                        const value=e.target.value;
                        setTriggerConditions(value?{match:'all',rules:[{field:'newStageId',operator:'eq',value}]}:{});
                        setSample(JSON.stringify({newStageId:value}));
                      }}>
                      <option value="">Any stage</option>
                      {stageRule && !stages.some(s=>s.id===stageRule.value) && <option value={String(stageRule.value)}>Saved stage unavailable</option>}
                      {stageOptions}
                    </select>
                    {pipelines.isError && <span role="alert">Cannot load pipeline stages.</span>}
                  </label> : <p>Existing advanced trigger rules are preserved.</p>
                )}

                {selectedNode.type === 'CONDITION' && (
                  <div className="space-y-2.5">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Field</span>
                      <Input
                        value={String(selectedNode.config?.field ?? '')}
                        onChange={(e) => updateSelectedConfig('field', e.target.value)}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Operator</span>
                      <select
                        value={String(selectedNode.config?.operator ?? 'eq')}
                        onChange={(e) => updateSelectedConfig('operator', e.target.value)}
                        className="rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm"
                      >
                        {['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'in'].map((op) => (
                          <option key={op} value={op}>{op}</option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Value</span>
                      <Input
                        value={String(selectedNode.config?.value ?? '')}
                        onChange={(e) => updateSelectedConfig('value', e.target.value)}
                      />
                    </label>
                  </div>
                )}

                {selectedNode.type === 'WEBHOOK' && (
                  <div className="space-y-2.5">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">HTTP Method</span>
                      <select
                        value={String(selectedNode.config?.method ?? 'POST')}
                        onChange={(e) => updateSelectedConfig('method', e.target.value)}
                        className="rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm"
                      >
                        {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                          <option key={m} value={m}>{m}</option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Endpoint URL</span>
                      <Input
                        value={String(selectedNode.config?.url ?? '')}
                        onChange={(e) => updateSelectedConfig('url', e.target.value)}
                      />
                    </label>
                    <WorkflowFields key={selectedNode.id} legend="Fields to send" rawLabel="JSON Payload"
                      value={typeof selectedNode.config?.body==='string' ? selectedNode.config.body : JSON.stringify(selectedNode.config?.body ?? {})}
                      change={body=>updateSelectedConfig('body',body)} />
                  </div>
                )}

                {(selectedNode.type === 'EMAIL' || selectedNode.type === 'NOTIFY') && (
                  <div className="space-y-2.5">
                    {selectedNode.type === 'NOTIFY' && (
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-semibold text-on-surface-variant">Channel</span>
                        <select
                          value={String(selectedNode.config?.channel ?? 'IN_APP')}
                          onChange={(e) => updateSelectedConfig('channel', e.target.value)}
                          className="rounded-lg border border-outline-variant bg-surface px-2.5 py-1.5 text-sm"
                        >
                          {['IN_APP'].map((ch) => (
                            <option key={ch} value={ch}>{ch}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Recipient</span>
                      {selectedNode.type === 'EMAIL' ? <Input
                        value={String(selectedNode.config?.to ?? '')}
                        onChange={(e) => updateSelectedConfig('to', e.target.value)}
                      /> : <NotificationRecipient value={String(selectedNode.config?.recipient ?? '{{trigger.ownerId}}')}
                        onChange={recipient=>updateSelectedConfig('recipient',recipient)} />}
                    </label>
                    {selectedNode.type === 'EMAIL' && (
                      <label className="flex flex-col gap-1">
                        <span className="text-xs font-semibold text-on-surface-variant">Subject</span>
                        <Input
                          value={String(selectedNode.config?.subject ?? '')}
                          onChange={(e) => updateSelectedConfig('subject', e.target.value)}
                        />
                      </label>
                    )}
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Message / Body</span>
                      <textarea
                        rows={3}
                        value={String(selectedNode.config?.body ?? selectedNode.config?.message ?? '')}
                        onChange={(e) =>
                          updateSelectedConfig(selectedNode.type === 'EMAIL' ? 'body' : 'message', e.target.value)
                        }
                        className="rounded-lg border border-outline-variant bg-surface p-2 text-xs"
                      />
                    </label>
                  </div>
                )}

                {selectedNode.type === 'WAIT' && (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Duration</span>
                      <Input
                        type="number"
                        min={1}
                        value={String(selectedNode.config?.duration ?? 24)}
                        onChange={(e) => updateSelectedConfig('duration', Number(e.target.value) || 1)}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs font-semibold text-on-surface-variant">Unit</span>
                      <select
                        value={String(selectedNode.config?.unit ?? 'hours')}
                        onChange={(e) => updateSelectedConfig('unit', e.target.value)}
                        className="rounded-lg border border-outline-variant bg-surface px-2 py-1.5 text-sm"
                      >
                        <option value="minutes">Minutes</option>
                        <option value="hours">Hours</option>
                        <option value="days">Days</option>
                      </select>
                    </label>
                  </div>
                )}

                {!['TRIGGER', 'CONDITION', 'WEBHOOK', 'EMAIL', 'NOTIFY', 'WAIT'].includes(selectedNode.type) && (
                  <div className="space-y-2">
                    {Object.entries(selectedNode.config ?? {})
                      .filter(([k]) => k !== '_pos')
                      .map(([k, v]) => typeof v==='object' && !advanced ?
                        <p key={k}>{k} · Advanced settings preserved</p> : (
                        <label key={k} className="flex flex-col gap-1">
                          <span className="text-xs font-semibold capitalize text-on-surface-variant">{k}</span>
                          <Input
                            value={typeof v === 'string' ? v : JSON.stringify(v)}
                            onChange={(e) => updateSelectedConfig(k, e.target.value)}
                          />
                        </label>
                      ))}
                  </div>
                )}

                {/* Expression Chips */}
                <div className="border-t border-outline-variant pt-3">
                  <div className="mb-1.5 flex items-center gap-1 text-[10px] font-bold uppercase text-on-surface-variant">
                    <Sparkles className="h-3 w-3 text-primary" /> Copy Expression Token
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {EXPRESSION_CHIPS.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(chip);
                          toast({ title: `Copied ${chip}`, variant: 'success' });
                        }}
                        className="rounded bg-surface-container-high px-1.5 py-0.5 font-mono text-[10px] text-on-surface hover:bg-primary-container hover:text-primary"
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {/* Preview path */}
            {simTrace.length > 0 && (
              <div className="border-t border-outline-variant pt-3">
                <div className="mb-2 text-[11px] font-bold uppercase text-emerald-600">
                  Dry-Run Trace ({simTrace.length} steps)
                </div>
                <ol className="space-y-1.5 text-xs">
                  {simTrace.map((step, i) => (
                    <li key={step.nodeId} className="flex items-center gap-2 rounded-md bg-emerald-500/10 px-2 py-1 text-on-surface">
                      <span className="font-mono text-[10px] font-bold text-emerald-700">{i + 1}.</span>
                      <span>{step.nodeId} · {step.detail}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

function TimerFields({schedule,change,disabled}:{schedule:unknown; change:(s:Record<string,unknown>)=>void;disabled:boolean}) {
  const config = (schedule ?? {}) as Record<string,unknown>;
  const mode = 'dailyAt' in config ? 'dailyAt' : 'cron' in config ? 'cron' : 'intervalMinutes';
  return <fieldset className="grid gap-3 text-sm" disabled={disabled}>
    <legend className="font-semibold">Run schedule</legend>
    <label>Repeat
      <select value={mode} className="block w-full rounded border p-2" onChange={e=>change(e.target.value==='intervalMinutes'
        ? {intervalMinutes:15} : { [e.target.value]:e.target.value==='dailyAt'?'09:00':'0 9 * * 1-5', timezone:'UTC' })}>
        <option value="intervalMinutes">Every few minutes</option>
        <option value="dailyAt">Daily</option>
        <option value="cron">Custom schedule</option>
      </select>
    </label>
    {mode==='intervalMinutes' ? <label>Minutes between runs
        <input type="number" min={1} max={525600} value={Number(config.intervalMinutes)||''} className="block w-full rounded border p-2"
          onChange={e=>change({intervalMinutes:Number(e.target.value)})}/></label>
      : <>
        <label>{mode==='dailyAt'?'Local time':'Cron expression'}
          <input type={mode==='dailyAt'?'time':'text'} value={String(config[mode]??'')} className="block w-full rounded border p-2"
            onChange={e=>change({...config,[mode]:e.target.value})}/>
        </label>
        <label>Time zone
          <input list="workflow-zones" value={String(config.timezone??'UTC')} className="block w-full rounded border p-2"
            onChange={e=>change({...config,timezone:e.target.value})}/>
          <datalist id="workflow-zones">{['UTC','Africa/Cairo','Asia/Riyadh','Asia/Dubai','Europe/London','America/New_York'].map(zone=><option key={zone}>{zone}</option>)}</datalist>
        </label>
      </>}
    <p>Separate paths from the same trigger run in connection order.</p>
  </fieldset>;
}
