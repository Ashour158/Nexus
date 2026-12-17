'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Send } from 'lucide-react';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';

type State = 'NoConsent' | 'TemplateOnly' | 'SessionOpen24h' | 'OptedOut';
type Template = { name: string; language: string; category: string; body: string };
const labels: Record<State, string> = {
  NoConsent: 'No consent recorded. Verify opt-in before sending.',
  OptedOut: 'Opted out. A new explicit opt-in is required.',
  TemplateOnly: 'Outside the 24-hour window. Use an approved template.',
  SessionOpen24h: '24-hour conversation open',
};
const templateId = (item: Template) => item.name + '/' + item.language;

interface Props {
  to: string;
  contactId?: string;
  quote?: { id: string; number: string; total: string; currency: string };
  initialText?: string;
  resolveLink?: () => Promise<string | undefined>;
  onSent?: () => void;
}

// Key the entire editor by recipient so drafts, consent evidence and template
// values cannot travel with the user to another conversation.
export function WhatsAppComposer(props: Props) {
  const tenantId = useAuthStore(s => s.tenantId);
  return <Editor key={JSON.stringify([tenantId, props.contactId, props.to, props.quote?.id])} tenantId={tenantId} {...props} />;
}

function Editor({ tenantId, to, contactId, quote, initialText, resolveLink, onSent }: Props & { tenantId: string | null }) {
  const canSend = useAuthStore(s => s.hasPermission('contacts:update'));
  const canOffer = useAuthStore(s => s.hasPermission('quotes:update'));
  const [offerMode, setOfferMode] = useState(false);
  const [provider, setProvider] = useState('');
  const offer = canOffer && offerMode ? quote : undefined;
  const client = useQueryClient();
  const [evidence, setEvidence] = useState('');
  const [draft, setDraft] = useState(initialText ?? '');
  const [templateMode, setTemplateMode] = useState(false);
  const [chosen, setChosen] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const windowKey = ['whatsapp-window', tenantId, to];
  const catalogKey = ['whatsapp-templates', tenantId];
  const policy = useQuery({
    queryKey: windowKey, retry: false, enabled: Boolean(tenantId && to), refetchInterval: 60_000,
    queryFn: () => apiClients.comms.get<{ state: State }>('/whatsapp/window', { params: { to } }),
  });
  const state = policy.data?.state;
  const allowed = state === 'SessionOpen24h' || state === 'TemplateOnly';
  const useTemplate = state === 'TemplateOnly' || templateMode;
  const consent = useMutation({
    mutationFn: () => apiClients.comms.post('/whatsapp/consent', { to, granted: !allowed, evidence: evidence.trim() }),
    onSuccess: async () => {
      setEvidence('');
      await client.invalidateQueries({ queryKey: windowKey });
    },
  });
  const catalog = useQuery({
    queryKey: catalogKey, retry: false, enabled: canSend && allowed && useTemplate,
    queryFn: () => apiClients.comms.get<Template[]>('/whatsapp/templates'),
  });
  const sync = useMutation({
    mutationFn: () => apiClients.comms.post<Template[]>('/whatsapp/templates/sync', {}),
    onSuccess: data => {
      client.setQueryData(catalogKey, data);
      setChosen('');
      setValues({});
    },
  });
  const item = catalog.data?.find(row => templateId(row) === chosen);
  const body = item?.body ?? '';
  const numbers = [...new Set(Array.from(body.matchAll(/\{\{(\d+)\}\}/g), m => m[1]!))].sort((a, b) => Number(a) - Number(b));
  const validBody = Boolean(body.trim()) && numbers.every((n, i) => n === String(i + 1)) &&
    !body.replace(/\{\{\d+\}\}/g, '').includes('{{');
  const replacement: Record<string, string> = offer
    ? { 1: offer.number, 2: offer.total, 3: offer.currency }
    : values;
  const preview = body.replace(/\{\{(\d+)\}\}/g, (token, n: string) => replacement[n]?.trim() || token);
  const link = useMutation({
    mutationFn: async (slot: string) => {
      const url = await resolveLink?.();
      if (!url) throw Error('Could not generate a review link.');
      return { slot, url };
    },
    onSuccess: ({ slot, url }) => setValues(current => ({ ...current, [slot]: url })),
  });
  const ready = useTemplate
    ? item && validBody && !catalog.isError && (offer ? numbers.length === 3 : numbers.every(n => values[n]?.trim()))
    : Boolean(offer || draft.trim());
  const send = useMutation({
    mutationFn: async () => {
      if (!allowed || !ready || !canSend || policy.isError) throw Error('Check the conversation before sending.');
      const payload: Record<string, unknown> = { to, ...(contactId ? { contactId } : {}) };
      if (offer) {
        const result = await apiClients.comms.post<{ messageId: string; approvalId: string }>(
          '/whatsapp/send-quote/' + encodeURIComponent(offer.id), {
            to, ...(provider ? { provider } : {}),
            ...(useTemplate && item ? { templateName: item.name, templateLanguage: item.language } : {}),
          });
        if (!result?.approvalId) throw Error('No approval reference returned. Check the thread before retrying.');
        return result;
      }
      if (useTemplate && item) {
        Object.assign(payload, {
          type: 'template', templateName: item.name, templateLanguage: item.language,
          templateComponents: numbers.length ? [{
            type: 'body', parameters: numbers.map(n => ({ type: 'text', text: values[n]!.trim() })),
          }] : [],
        });
      } else {
        const url = await resolveLink?.();
        if (resolveLink && !url) throw Error('Could not generate a review link.');
        Object.assign(payload, { type: 'text', text: draft.trim() + (url ? '\n\nReview & approve online: ' + url : '') });
      }
      const result = await apiClients.comms.post<{ messageId: string }>('/whatsapp/send', payload);
      if (!result?.messageId) throw Error('No delivery reference returned. Check the thread before retrying.');
      return result;
    },
    onSuccess: () => {
      if (!initialText) setDraft('');
      setValues({});
      setChosen('');
      onSent?.();
    },
    onError: () => { void policy.refetch(); },
  });

  if (!tenantId || !to) return null;
  if (policy.isLoading) return <p className="text-sm" role="status">Checking conversation…</p>;
  if (!state || !labels[state] || policy.isError) return (
    <p className="text-sm text-error" role="alert">Could not check the conversation. <button type="button" className="underline" onClick={() => void policy.refetch()}>Retry</button></p>
  );
  const busy = send.isPending || consent.isPending || link.isPending || sync.isPending;
  return (
    <div className="space-y-3 text-sm text-on-surface">
      <p className="text-xs font-medium text-on-surface-variant">{labels[state]}</p>
      {canSend && (
        <details open={!allowed || undefined} className="text-xs">
          <summary className="cursor-pointer text-primary">{allowed ? 'Record opt-out' : 'Record opt-in'}</summary>
          <div className="mt-2 flex flex-wrap gap-2">
            <Input className="min-w-40 flex-1" aria-label="Consent evidence" maxLength={500} value={evidence} disabled={busy}
              placeholder="Source, date and consent reference" onChange={e => setEvidence(e.target.value)} />
            <Button variant="secondary" disabled={evidence.trim().length < 3 || busy} onClick={() => consent.mutate()}>
              {allowed ? 'Save opt-out' : 'Save opt-in'}
            </Button>
          </div>
          {consent.error && <p className="text-error" role="alert">{consent.error.message}</p>}
        </details>
      )}
      {canSend && allowed && (
        <fieldset disabled={busy} className="min-w-0 space-y-3">
          {quote && canOffer && (
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={offerMode} onChange={e => {
                setOfferMode(e.target.checked); setValues({}); setChosen(''); send.reset();
              }} />
              Request buyer approval
            </label>
          )}
          {offer && (
            <div className="space-y-2">
              <label className="flex flex-wrap items-center gap-2 text-xs">
                Payment provider
                <select className="rounded-lg border border-outline-variant bg-surface p-2" value={provider}
                  onChange={e => setProvider(e.target.value)}>
                  <option value="">Workspace default</option>
                  <option value="MOYASAR">Moyasar</option><option value="TAP">Tap</option>
                </select>
              </label>
              <p className="text-xs text-on-surface-variant">
                The verified buyer can approve the quote or request changes.
                {useTemplate && ' Choose a template with three variables for quote number, amount and currency, and two quick replies.'}
              </p>
            </div>
          )}
          {state === 'SessionOpen24h' && (
            <label className="flex items-center gap-2 text-xs">
              <input type="checkbox" checked={templateMode} onChange={e => { setTemplateMode(e.target.checked); send.reset(); }} />
              Use an approved template
            </label>
          )}
          {useTemplate ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <select aria-label="Approved template" value={chosen} className="h-10 min-w-40 flex-1 rounded-lg border border-outline-variant bg-surface px-2"
                  onChange={e => { setChosen(e.target.value); setValues({}); send.reset(); }}>
                  <option value="">Choose an approved template</option>
                  {catalog.data?.map(row => <option key={templateId(row)} value={templateId(row)}>{row.name} · {row.language} · {row.category}</option>)}
                </select>
                <Button variant="secondary" size="sm" isLoading={sync.isPending} disabled={catalog.isFetching} onClick={() => sync.mutate()}>Sync templates</Button>
              </div>
              {catalog.isError && <p role="alert" className="text-error">Could not load templates. Sync to retry.</p>}
              {sync.error && <p role="alert" className="text-error">{sync.error.message}</p>}
              {catalog.isSuccess && !catalog.data?.length && <p>No approved templates available. Sync to refresh.</p>}
              {item && !validBody && <p role="alert">Choose a template with a text body and numbered variables.</p>}
              {offer && item && numbers.length !== 3 && <p role="alert">This template needs exactly three quote variables.</p>}
              {!offer && validBody && numbers.map(n => (
                <div key={n} className="flex flex-wrap items-center gap-2">
                  <Input aria-label={'Variable ' + n} placeholder={'Variable {{' + n + '}}'} value={values[n] ?? ''}
                    className="min-w-40 flex-1" onChange={e => setValues({ ...values, [n]: e.target.value })} />
                  {resolveLink && <Button variant="secondary" size="sm" onClick={() => link.mutate(n)}>Insert quote link</Button>}
                </div>
              ))}
              {link.error && <p role="alert" className="text-error">{link.error.message}</p>}
              {validBody && <p aria-label="Template preview" className="whitespace-pre-wrap break-words rounded-lg bg-surface-container-low p-3">{preview}</p>}
            </>
          ) : offer ? (
            <p className="rounded-lg bg-surface-container-low p-3">Quote {offer.number} · {offer.total} {offer.currency}</p>
          ) : (
            <Textarea aria-label="WhatsApp message" value={draft} rows={2} placeholder="Type a message…" onChange={e => { setDraft(e.target.value); send.reset(); }} />
          )}
          <Button isLoading={send.isPending} disabled={busy || !ready || policy.isFetching} onClick={() => send.mutate()}>
            <Send size={15} /> {offer ? 'Send approval request' : useTemplate ? 'Send template' : 'Send message'}
          </Button>
          {send.error && <p role="alert" className="text-error">{send.error.message || 'Message could not be sent.'}</p>}
          {send.isSuccess && <p role="status" className="text-success">{offer ? 'Approval request sent.' : 'Message sent.'}</p>}
        </fieldset>
      )}
    </div>
  );
}
