'use client';

import { CommercialMilestones } from './commercial-milestones';
import { LayoutDesigner } from './layout-designer';
import { importWord, layoutError } from './quote-layout';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, GitBranch, UploadCloud, Zap } from 'lucide-react';
import { useAuthStore } from '@/stores/auth.store';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';

type Rule = {
  id: string;
  name: string;
  trigger: string;
  isActive: boolean;
  conditions?: Record<string, unknown>;
  actions?: Array<Record<string, unknown>>;
};

type Template = {
  id: string;
  name: string;
  version: number;
  status: string;
  contentType: string;
  isDefault: boolean;
  body?: string;
  language?: string;
  variables?: Array<{ key: string; value: string }>;
};

const triggerOptions = [
  { value: 'deal_stage_changed', label: 'Deal stage changed' },
  { value: 'rfq_received', label: 'RFQ received' },
  { value: 'deal_created', label: 'Deal created' },
  { value: 'quote_expiring', label: 'Quote expiring' },
  { value: 'discount_requested', label: 'Discount requested' },
];

export default function QuoteAutomationPage(): JSX.Element {
  const tenant = useAuthStore(s => s.tenantId);
  const actor = useAuthStore(s => s.userId);
  const token = useAuthStore((s) => s.accessToken);
  const qc = useQueryClient();
  const [ruleForm, setRuleForm] = useState({
    name: '',
    trigger: 'deal_stage_changed',
    stage: 'Proposal',
    minAmount: '50000',
    actionType: 'create_quote',
    assignTo: 'deal_owner',
  });
  const [templateForm, setTemplateForm] = useState({
    name: '',
    version: '1',
    terms: '',
    paymentTerms: 'NET_30',
    language: 'en',
    isDefault: false,
    body: '<h1>Quote {{quoteNumber}}</h1><h2>{{name}}</h2>{{lineItems}}<p>Total: {{currency}} {{total}}</p><p>Valid until: {{expiresAt}}</p><p>Payment: {{paymentTerms}}</p><p>{{terms}}</p><p>{{notes}}</p>',
    fileName: '',

    contentType: 'text/html',
  });

  const rules = useQuery({
    queryKey: ['quote-automation-rules', tenant, actor],
    queryFn: async () => {
      const res = await fetch('/api/finance/quote-automation-rules', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      return (json.data ?? []) as Rule[];
    },
  });

  const templates = useQuery({
    queryKey: ['quote-templates-admin', tenant, actor],
    queryFn: async () => {
      const res = await fetch('/api/finance/quote-templates', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error('Could not load quote templates');
      return (json.data ?? []) as Template[];
    },
  });

  const createRule = useMutation({
    mutationFn: async () => {
      const conditions: Record<string, unknown> = {};
      if (ruleForm.trigger === 'deal_stage_changed') conditions.stage = ruleForm.stage;
      if (ruleForm.trigger === 'rfq_received') conditions.rfqStatus = 'REVIEWING';
      if (ruleForm.trigger === 'quote_expiring') conditions.daysBeforeExpiry = 7;
      if (ruleForm.minAmount) conditions.minAmount = Number(ruleForm.minAmount);

      const res = await fetch('/api/finance/quote-automation-rules', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: ruleForm.name.trim(),
          trigger: ruleForm.trigger,
          isActive: true,
          conditions,
          actions: [{ type: ruleForm.actionType, assignTo: ruleForm.assignTo }],
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error?.message ?? json.error ?? 'Create failed');
      return json.data as Rule;
    },
    onSuccess: () => {
      notify.success('Rule created');
      setRuleForm((s) => ({ ...s, name: '' }));
      qc.invalidateQueries({ queryKey: ['quote-automation-rules'] });
    },
    onError: (error) => notify.error('Rule validation failed', error.message),
  });

  const createTemplate = useMutation({
    mutationFn: async () => {

      const res = await fetch('/api/finance/quote-templates', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: templateForm.name.trim(),
          version: Number(templateForm.version),
          language: templateForm.language,
          isDefault: templateForm.isDefault,
          status: 'ACTIVE',
          contentType: templateForm.contentType,
          body: templateForm.body,

          variables: [
            ...['quoteNumber', 'name', 'total', 'expiresAt'].map(key => ({ key })),
            { key: 'terms', value: templateForm.terms.trim() },
            { key: 'paymentTerms', value: templateForm.paymentTerms },
          ],
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error?.message ?? 'Template validation failed');
      return json.data as Template;
    },
    onSuccess: () => {
      notify.success('Template saved');
      setTemplateForm((s) => ({ ...s, name: '', fileName: '', isDefault: false }));
      qc.invalidateQueries({ queryKey: ['quote-templates-admin'] });
      qc.invalidateQueries({ queryKey: ['quote-templates-picker'] });
      qc.invalidateQueries({ queryKey: ['quotes', 'templates'] });
    },
    onError: (error) => notify.error('Template rejected', error.message),
  });

  const toggle = useMutation({
    mutationFn: async (rule: Rule) => {
      const res = await fetch(`/api/finance/quote-automation-rules/${rule.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !rule.isActive }),
      });
      return res.json();
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ['quote-automation-rules'] }),
  });

  async function onTemplateFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    event.currentTarget.value = '';
    const word = /\.docx$/i.test(file.name);
    if ((!word && !/\.html?$/i.test(file.name)) || !file.size || file.size > (word ? 5_000_000 : 131072)) {
      notify.error('Template rejected', 'Select a DOCX up to 5 MB or HTML up to 128 KiB.');
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      const body = word ? await importWord(buffer) : new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      if (!body.includes('{{quoteNumber}}')) throw new Error('Include {{quoteNumber}}.');
      setTemplateForm(s => ({ ...s, fileName: file.name, body }));
    } catch (error) {
      notify.error('Template rejected', error instanceof Error ? error.message : 'Check the file format.');
    }
  }
  function submitRule(event: FormEvent) {
    event.preventDefault();
    createRule.mutate();
  }

  const layoutIssue = layoutError(templateForm.body);
  function submitTemplate(event: FormEvent) {
    event.preventDefault();
    if (!layoutIssue && !createTemplate.isPending) createTemplate.mutate();
  }

  return (
    <div className="space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-semibold text-on-surface">Quote Automation & Templates</h1>
        <p className="mt-1 text-sm text-on-surface-variant">Set up repeatable sales actions and reusable customer documents.</p>
      </header>

      <CommercialMilestones />

      <section className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <form onSubmit={submitRule} className="rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <Zap className="h-5 w-5 text-primary" />
            <h2 className="text-lg font-bold text-on-surface">Create automation rule</h2>
          </div>
          <div className="mt-4 grid gap-3">
            <Field label="Rule name">
              <input required minLength={3} value={ruleForm.name} onChange={(e) => setRuleForm((s) => ({ ...s, name: e.target.value }))} className="input" placeholder="Create enterprise quote at proposal" />
            </Field>
            <Field label="Trigger">
              <select value={ruleForm.trigger} onChange={(e) => setRuleForm((s) => ({ ...s, trigger: e.target.value }))} className="input">
                {triggerOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </Field>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Stage / gate">
                <input value={ruleForm.stage} onChange={(e) => setRuleForm((s) => ({ ...s, stage: e.target.value }))} className="input" />
              </Field>
              <Field label="Minimum amount">
                <input required type="number" min="0" value={ruleForm.minAmount} onChange={(e) => setRuleForm((s) => ({ ...s, minAmount: e.target.value }))} className="input" />
              </Field>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Action">
                <select value={ruleForm.actionType} onChange={(e) => setRuleForm((s) => ({ ...s, actionType: e.target.value }))} className="input">
                  <option value="create_quote">Create quote</option>
                  <option value="request_approval">Request approval</option>
                  <option value="render_template">Render template</option>
                  <option value="send_notification">Send notification</option>
                </select>
              </Field>
              <Field label="Assign to">
                <select value={ruleForm.assignTo} onChange={(e) => setRuleForm((s) => ({ ...s, assignTo: e.target.value }))} className="input">
                  <option value="deal_owner">Deal owner</option>
                  <option value="quote_owner">Quote owner</option>
                  <option value="finance_queue">Finance queue</option>
                </select>
              </Field>
            </div>
            <Button type="submit" isLoading={createRule.isPending}>Validate & add rule</Button>
          </div>
        </form>

        <form id="templates" onSubmit={submitTemplate} className="rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <UploadCloud className="h-5 w-5 text-primary" />
            <h2 className="text-lg font-bold text-on-surface">Create quote template</h2>
          </div>
          <div className="mt-4 grid gap-3">
            <Field label="Template name">
              <input required minLength={3} value={templateForm.name} onChange={(e) => setTemplateForm((s) => ({ ...s, name: e.target.value }))} className="input" placeholder="Enterprise quote pack" />
            </Field>
            <div className="grid gap-3 md:grid-cols-3">
              <Field label="Version"><input required type="number" min="1" value={templateForm.version} onChange={(e) => setTemplateForm((s) => ({ ...s, version: e.target.value }))} className="input" /></Field>
              <Field label="Language"><select value={templateForm.language} onChange={(e) => setTemplateForm((s) => ({ ...s, language: e.target.value }))} className="input"><option value="en">English</option><option value="ar">Arabic</option></select></Field>
              <label className="flex items-end gap-2 text-sm font-semibold text-on-surface"><input type="checkbox" checked={templateForm.isDefault} onChange={(e) => setTemplateForm((s) => ({ ...s, isDefault: e.target.checked }))} /> Default</label>
            </div>
            <Field label="Payment terms">
              <select className="input" value={templateForm.paymentTerms} onChange={e => setTemplateForm(s => ({ ...s, paymentTerms: e.target.value }))}>
                {['NET_30', 'NET_60', 'NET_0', 'PREPAID'].map(key => <option key={key}>{key}</option>)}
              </select>
            </Field>
            <Field label="Terms and conditions">
              <textarea className="input min-h-24" maxLength={10000} value={templateForm.terms}
                onChange={e => setTemplateForm(s => ({ ...s, terms: e.target.value }))} />
            </Field>
            <p className="text-sm text-on-surface-variant">
              The standard layout includes the quote number, products, total, validity, payment terms, conditions and notes.
              You can adjust the terms before saving each quote.
            </p>
            <label className="block text-sm font-semibold">Import Word or HTML layout
              <input type="file" accept=".docx,.html,.htm" onChange={onTemplateFile} className="mt-2 block max-w-full text-xs" />
            </label>
            <p className="text-xs text-on-surface-variant">Import DOCX up to 5 MB or HTML up to 128 KiB. Word imports body text, headings and simple tables up to 30 rows by 8 columns.
              Images, headers and footers are omitted. Use {'{{lineItems}}'} on its own line for products.
              Review the layout before saving.</p>
            {templateForm.fileName && <p role="status" className="text-sm">Imported for review: {templateForm.fileName}</p>}
            <LayoutDesigner body={templateForm.body} language={templateForm.language} change={body => setTemplateForm(s => ({ ...s, body }))} />
            <details className="rounded-lg border border-outline-variant p-3 text-sm">
              <summary className="cursor-pointer font-semibold">Advanced HTML layout</summary>
              <p className="my-3">Use simple headings, paragraphs, tables or lists without attributes. Word exports keep simple table rows and cells and convert lists to paragraphs.</p>
              <Field label="HTML body">
                <textarea rows={7} maxLength={131072} value={templateForm.body} onChange={(e) => setTemplateForm((s) => ({ ...s, body: e.target.value }))} className="input min-h-28 font-mono" />
              </Field>
              <p className="text-xs">Keep {'{{quoteNumber}}'}. Use {'{{lineItems}}'} for the product list and {'{{terms}}'} for the reviewed conditions.</p>
            </details>
            {layoutIssue && <p role="alert" className="text-sm text-error">{layoutIssue}</p>}
            {createTemplate.isError && <p role="alert" className="text-sm text-error">{createTemplate.error.message}</p>}
            <Button type="submit" variant="secondary" disabled={Boolean(layoutIssue)} isLoading={createTemplate.isPending}>Validate & save template</Button>
          </div>
        </form>
      </section>

      <section className="grid grid-cols-1 gap-6 xl:grid-cols-2">
        <ListPanel icon={GitBranch} title="Automation rules">
          {(rules.data ?? []).map((rule) => (
            <div key={rule.id} className="rounded-lg border border-outline-variant bg-surface-container-low p-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-bold text-on-surface">{rule.name}</p>
                  <p className="text-xs text-on-surface-variant">{rule.trigger} · {Object.keys(rule.conditions ?? {}).length} conditions · {rule.actions?.length ?? 0} actions</p>
                </div>
                <Button onClick={() => toggle.mutate(rule)} variant="secondary" className="h-8 px-2 text-xs">{rule.isActive ? 'Disable' : 'Enable'}</Button>
              </div>
            </div>
          ))}
        </ListPanel>
        <ListPanel icon={FileText} title="Quote templates">
          {templates.isError && <p role="alert">Could not load templates. <button className="underline" type="button" onClick={() => void templates.refetch()}>Retry</button></p>}
          {templates.isSuccess && !templates.data.length && <p>No templates yet. Create one above to reuse your terms.</p>}
          {(templates.data ?? []).map((template) => (
            <div key={template.id} className="rounded-lg border border-outline-variant bg-surface-container-low p-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-bold text-on-surface">{template.name} v{template.version}</p>
                  <p className="text-xs text-on-surface-variant">{template.contentType === 'text/html' ? 'Editable layout' : 'Legacy document'} · {template.status}</p>
                </div>
                {template.body && template.contentType === 'text/html' && <button type="button" className="text-primary underline" onClick={() => {
                  const field = (key: string) => Array.isArray(template.variables)
                    ? template.variables.find(v => v?.key === key)?.value : undefined;
                  const latest = (templates.data ?? []).reduce((version, item) =>
                    item.name === template.name && item.language === template.language ? Math.max(version, item.version) : version,
                  template.version);
                  setTemplateForm(s => ({ ...s, name: template.name, version: String(latest + 1),
                    language: template.language ?? 'en', body: template.body!, fileName: '', isDefault: false,
                    terms: field('terms') ?? '', paymentTerms: field('paymentTerms') ?? 'NET_30' }));
                  document.getElementById('templates')?.scrollIntoView();
                }}>Edit as new version</button>}
                {template.isDefault ? <span className="rounded bg-primary-container px-2 py-1 text-xs font-bold text-primary">Default</span> : null}
              </div>
            </div>
          ))}
        </ListPanel>
      </section>

      <style jsx>{`
        .input {
          width: 100%;
          border-radius: 0.5rem;
          border: 1px solid var(--border-color);
          background: var(--bg-primary);
          padding: 0.55rem 0.75rem;
          font-size: 0.875rem;
          color: var(--text-primary);
          outline: none;
        }
        .input:focus {
          border-color: var(--accent);
          box-shadow: 0 0 0 3px var(--accent-light);
        }
      `}</style>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="space-y-1 text-xs font-bold uppercase tracking-wide text-on-surface-variant"><span>{label}</span>{children}</label>;
}

function ListPanel({ icon: Icon, title, children }: { icon: ComponentType<{ className?: string }>; title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-outline-variant bg-surface p-5 shadow-sm">
      <div className="mb-4 flex items-center gap-3">
        <Icon className="h-5 w-5 text-primary" />
        <h2 className="text-lg font-bold text-on-surface">{title}</h2>
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  );
}
