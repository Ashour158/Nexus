'use client';

import { sendMessageRequest, draftKey, replyTarget } from '@/lib/send-message';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Inbox, Mail, RefreshCw, Search, Send, X } from 'lucide-react';
import { useWorkspaceLabel } from '@/components/layout/navigation-locale';
import { ModuleGate } from '@/components/layout/module-gate';
import { canReadTemplates } from '@/config/outreach-access';
import { useAuthStore } from '@/stores/auth.store';
import DOMPurify from 'dompurify';
import { RichTextEditor } from '@/components/ui/rich-text-editor';
import { CRMEmptyState, CRMModuleShell, CRMPageHeader } from '@/components/ui/crm';

interface Thread {
  threadId: string;
  id: string;
  subject: string;
  from: string;
  snippet: string;
  sentAt: string;
  isRead: boolean;
  messageCount: number;
  dealId?: string;
  contactId?: string;
}

interface Message {
  id: string;
  from: string;
  to: string;
  body: string;
  sentAt: string;
  isInbound: boolean;
}

interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  htmlBody: string;
  textBody: string;
  category: string;
}

function sanitizeEmailBody(html: string): string {
  if (!html) return '';
  if (typeof window === 'undefined') return html;
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'b', 'i', 'u', 'strong', 'em', 'br', 'p', 'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
      'span', 'div', 'a',
    ],
    ALLOWED_ATTR: ['href', 'target', 'rel'],
    ALLOW_DATA_ATTR: false,
    SANITIZE_DOM: true,
    WHOLE_DOCUMENT: false,
  });
}

export default function InboxPage() {
  return <ModuleGate path="/inbox"><Suspense><InboxContent /></Suspense></ModuleGate>;
}

function InboxContent() {
  const label = useWorkspaceLabel();
  const tenant = useAuthStore(s => s.tenantId);
  const canUseTemplates = useAuthStore(s => canReadTemplates(s.hasPermission));
  const userId = useAuthStore((s) => s.userId);
  // Same-origin middleware authenticates requests from the HttpOnly session after reload.
  const headers = { 'x-user-id': userId ?? '' };
  const [selectedThread, setSelectedThread] = useState<Thread | null>(null);
  const [showCompose, setShowCompose] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [editorKey, setEditorKey] = useState(0);
  const [composeKey, setComposeKey] = useState(0);
  const [composeBody, setComposeBody] = useState('');
  const [composeSubject, setComposeSubject] = useState('');
  const [composeTo, setComposeTo] = useState('');
  const qc = useQueryClient();
  const outlook = useSearchParams()?.get('outlook');

  const { data: connection, isLoading: connecting, isError: lookupFailed, refetch: checkConnection } = useQuery({
    queryKey: ['email-connection', tenant, userId],
    queryFn: async () => {
      const res = await fetch('/api/email/connection', { headers });
      if (!res.ok) throw new Error('Mailbox lookup unavailable');
      return res.json();
    },
    enabled: Boolean(userId),
  });

  const outlookSync = useQuery({
    queryKey: ['outlook-sync', tenant, userId, connection?.email],
    enabled: Boolean(connection?.connected && connection.provider === 'outlook'),
    retry: false,
    queryFn: async () => {
      const res = await fetch('/api/email/sync', { method: 'POST', headers });
      if (!res.ok || (await res.json()).data?.failures) throw new Error('Could not refresh Outlook.');
      await qc.invalidateQueries({ queryKey: ['inbox', tenant, userId] });
      return true;
    },
  });

  const { data: threads = [], isLoading, refetch, isError: failedInbox } = useQuery<Thread[]>({
    queryKey: ['inbox', tenant, userId, searchQuery],
    queryFn: async () => {
      const res = await fetch(`/api/email/inbox?q=${encodeURIComponent(searchQuery)}`, { headers });
      if (!res.ok) throw new Error("Unable to load messages.");
      return res.json();
    },
    enabled: Boolean(connection?.connected),
  });

  const { data: messages = [], isError: failedThread, refetch: retryThread } = useQuery<Message[]>({
    queryKey: ['thread', tenant, userId, selectedThread?.id],
    queryFn: async () => {
      const res = await fetch(`/api/email/threads/${encodeURIComponent(selectedThread!.id)}`, { headers });
      if (!res.ok) throw new Error("Unable to open this thread.");
      return res.json();
    },
    enabled: Boolean(selectedThread),
  });

  const { data: templates = [], isError: failedTemplates, refetch: retryTemplates } = useQuery<EmailTemplate[]>({
    queryKey: ['email-templates', tenant, userId],
    enabled: !!connection?.connected && showCompose && canUseTemplates,
    retry: false,
    queryFn: async () => {
      const res = await fetch('/api/templates/email?isActive=true');
      if (!res.ok) throw new Error('Could not load email templates.');
      const json = await res.json();
      return json.data ?? [];
    },
  });

  const recipient = replyTarget(messages);
  const key = draftKey(userId ?? null, selectedThread?.threadId ?? '', recipient);
  const replyBody = replies[key] ?? '';
  const sendMutation = useMutation({
    retry: false,
    mutationFn: (payload: { threadId: string; providerId?: string; body: string; to: string; subject: string; dealId?: string; contactId?: string }) =>
      sendMessageRequest('/api/email/send', payload, headers),
    onSuccess: (_, sent) => {
      if (sent.threadId) {
        const sentKey = draftKey(userId ?? null, sent.threadId, sent.to);
        setReplies(current => current[sentKey] === sent.body ? { ...current, [sentKey]: '' } : current);
        setEditorKey((key) => key + 1);
        void qc.invalidateQueries({ queryKey: ['thread', tenant, userId, sent.providerId] });
      }
      void qc.invalidateQueries({ queryKey: ['inbox', tenant, userId] });
    },
  });

  const applyTemplate = (template: EmailTemplate) => {
    setComposeKey((k) => k + 1);
    setComposeSubject(template.subject);
    setComposeBody(template.htmlBody);
  };

  if (connecting) return <p className="p-6" role="status">Checking mailbox…</p>;
  if (lookupFailed) return (
    <div className="p-6" role="alert">
      Could not check your mailbox.{' '}
      <button type="button" className="underline" onClick={() => void checkConnection()}>Retry</button>
    </div>
  );
  if (!connection?.connected) {
    return (
      <CRMModuleShell>
        <CRMPageHeader icon={Inbox} title="Inbox" />
        {outlook && <p role="alert" className="text-sm text-error">
          {outlook === 'disabled' ? 'Outlook is not configured for this workspace.' : 'Unable to connect Outlook. Try again.'}
        </p>}
        <CRMEmptyState
          icon={Mail}
          title="Connect Your Email"
          description="Connect Gmail or Outlook to read and reply to emails without leaving NEXUS."
          action={<div className="flex flex-wrap justify-center gap-3">
          <a href="/api/email/oauth/gmail/init" className="rounded-lg border border-outline-variant bg-surface px-5 py-2.5 text-sm font-medium text-on-surface hover:bg-surface-container-low">Connect Gmail</a>
          <a href="/api/email/oauth/outlook/init" className="rounded-lg border border-outline-variant bg-surface px-5 py-2.5 text-sm font-medium text-on-surface hover:bg-surface-container-low">Connect Outlook</a>
          </div>}
        />
      </CRMModuleShell>
    );
  }

  return (
    <CRMModuleShell className="space-y-4">
      {outlookSync.isError && <p role="alert" className="text-sm text-error">Outlook sync failed. Showing previously synced messages.</p>}
      <CRMPageHeader icon={Inbox} title="Inbox" />
    <div className="flex h-[calc(100vh-14rem)] overflow-hidden rounded-xl border border-outline-variant bg-surface shadow-card">
      <div className={`flex flex-col border-e border-outline-variant ${selectedThread ? 'hidden w-80 md:flex' : 'w-full md:w-80'}`}>
        <div className="flex items-center gap-2 border-b border-outline-variant p-3">
          <div className="relative flex-1">
            <Search className="absolute start-2.5 top-2.5 h-4 w-4 text-on-surface-variant" />
            <input aria-label={label("Search emails")} value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder={label("Search emails")} className="w-full rounded-lg border border-outline-variant py-2 ps-8 pe-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary" />
          </div>
          <button onClick={() => connection.provider === 'outlook' ? void outlookSync.refetch() : void refetch()} className="rounded-lg p-2 hover:bg-surface-container-high" title="Refresh" aria-label="Refresh inbox"><RefreshCw className="h-4 w-4 text-on-surface-variant" /></button>
          <button onClick={() => setShowCompose(true)} className="rounded-lg bg-primary px-3 py-2 text-sm font-medium text-on-primary hover:bg-primary/90">{label("Compose")}</button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {isLoading ? <div className="p-4 text-sm text-on-surface-variant">Loading emails...</div> : null}
          {failedInbox && <p role="alert" className="p-4 text-sm text-error">{label('Unable to load messages.')} <button className="underline" onClick={() => void refetch()}>{label('Try again')}</button></p>}
          {!failedInbox && !isLoading && threads.length === 0 ? <div className="p-8 text-center text-sm text-on-surface-variant">No emails found</div> : null}
          {threads.map((thread) => (
            <button key={thread.id} onClick={() => setSelectedThread(thread)} className={`w-full border-b border-outline-variant p-3 text-start transition-colors hover:bg-primary-container/40 ${selectedThread?.id === thread.id ? 'bg-primary-container' : ''}`}>
              <div className="mb-0.5 flex items-start justify-between gap-2">
                <span className={`truncate text-sm ${!thread.isRead ? 'font-semibold text-on-surface' : 'text-on-surface'}`}>{thread.from.split('<')[0].trim()}</span>
                <span className="shrink-0 text-xs text-on-surface-variant">{new Date(thread.sentAt).toLocaleDateString()}</span>
              </div>
              <div className={`mb-0.5 truncate text-sm ${!thread.isRead ? 'font-medium text-on-surface' : 'text-on-surface-variant'}`}>{thread.subject}</div>
              <div className="truncate text-xs text-on-surface-variant">{thread.snippet}</div>
            </button>
          ))}
        </div>
      </div>

      {selectedThread ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-3 border-b border-outline-variant p-4">
            <button onClick={() => setSelectedThread(null)} className="rounded-lg p-1.5 hover:bg-surface-container-high md:hidden" aria-label="Back to inbox"><ChevronLeft className="h-4 w-4" /></button>
            <div className="flex-1">
              <h2 className="font-semibold text-on-surface">{selectedThread.subject}</h2>
              <p className="text-sm text-on-surface-variant">{selectedThread.messageCount} messages</p>
            </div>
          </div>
          <div className="flex-1 space-y-4 overflow-y-auto p-4">
            {failedThread && <p role="alert" className="text-sm text-error">{label('Unable to open this thread.')} <button className="underline" onClick={() => void retryThread()}>{label('Try again')}</button></p>}
            {messages.map((msg) => (
              <div key={msg.id} className={`flex ${msg.isInbound ? 'justify-start' : 'justify-end'}`}>
                <div className={`max-w-[80%] break-words rounded-xl p-4 ${msg.isInbound ? 'bg-surface-container-high text-on-surface' : 'bg-primary text-on-primary'}`}>
                  <div className={`mb-2 text-xs ${msg.isInbound ? 'text-on-surface-variant' : 'text-on-primary/80'}`}>{msg.isInbound ? msg.from : 'You'} · {new Date(msg.sentAt).toLocaleString()}</div>
                  <div className="whitespace-pre-wrap text-sm" dangerouslySetInnerHTML={{ __html: sanitizeEmailBody(msg.body) }} />
                </div>
              </div>
            ))}
          </div>
          <div className="border-t border-outline-variant p-4">
            <p className="mb-2 text-sm">Reply to {recipient || "the sender once messages load"}</p>
            <RichTextEditor
              key={key + ':' + editorKey}
              disabled={sendMutation.isPending}
              content={replyBody}
              onChange={(text) => setReplies((prev) => ({ ...prev, [key]: text }))}
              placeholder="Write your reply..."
              minHeight="100px"
            />
            <div className="flex items-center justify-between mt-2">
              <span role="status" className="text-sm text-error">{sendMutation.variables?.threadId === selectedThread.threadId && sendMutation.variables.to === recipient && sendMutation.error?.message}</span>
              <button onClick={() => {
                if (!selectedThread || !replyBody.trim() || !recipient || !selectedThread.threadId || sendMutation.isPending) return;
                sendMutation.mutate({ threadId: selectedThread.threadId, providerId: selectedThread.id, dealId: selectedThread.dealId, contactId: selectedThread.contactId, to: recipient, subject: `Re: ${selectedThread.subject}`, body: replyBody });
              }} disabled={!replyBody.trim() || !recipient || !selectedThread.threadId || sendMutation.isPending} className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-1.5 text-sm font-medium text-on-primary hover:bg-primary/90 disabled:opacity-50"><Send className="h-3.5 w-3.5" />{sendMutation.isPending ? 'Sending...' : 'Send'}</button>
            </div>
          </div>
        </div>
      ) : (
        <div className="hidden flex-1 items-center justify-center text-on-surface-variant md:flex"><div className="text-center"><Inbox className="mx-auto mb-3 h-12 w-12 opacity-30" /><p className="text-sm">Select a thread to read</p></div></div>
      )}

      {showCompose ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-end justify-end p-4">
          <div role="region" aria-label={label("New Email")} className="pointer-events-auto max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-xl border border-outline-variant bg-surface shadow-2xl">
            <div className="flex items-center justify-between bg-surface-container-highest px-4 py-3">
              <span className="text-sm font-medium text-on-surface">{label("New Email")}</span>
              <button onClick={() => setShowCompose(false)} className="rounded p-1 hover:bg-surface-container-high" aria-label="Close compose"><X className="h-4 w-4 text-on-surface-variant" /></button>
            </div>
            <fieldset disabled={sendMutation.isPending} className="space-y-3 p-4">
              <input aria-label={label("To")} value={composeTo} onChange={(e) => setComposeTo(e.target.value)} placeholder={label("To")} className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm" />
              {canUseTemplates && failedTemplates && <p role="alert" className="text-sm text-error">{label('Templates unavailable.')} <button className="underline" onClick={() => void retryTemplates()}>{label('Try again')}</button></p>}
              <div className="flex flex-wrap gap-2">
                <input aria-label={label("Subject")} value={composeSubject} onChange={(e) => setComposeSubject(e.target.value)} placeholder={label("Subject")} className="min-w-0 flex-1 rounded-lg border border-outline-variant px-3 py-2 text-sm" />
                {canUseTemplates && templates.length > 0 ? (
                  <div className="relative max-w-full">
                    <select aria-label={label("Template")}
                      onChange={(e) => {
                        const t = templates.find((tm) => tm.id === e.target.value);
                        if (t) applyTemplate(t);
                      }}
                      className="max-w-full rounded-lg border border-outline-variant px-3 py-2 text-sm bg-surface"
                      defaultValue=""
                    >
                      <option value="" disabled>{label("Template")}</option>
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>{t.name}</option>
                      ))}
                    </select>
                  </div>
                ) : null}
              </div>
              <RichTextEditor
                key={composeKey}
                disabled={sendMutation.isPending}
                content={composeBody}
                onChange={setComposeBody}
                placeholder="Write your message..."
                minHeight="200px"
              />
              {sendMutation.variables?.threadId === '' && sendMutation.error && <p role="alert" className="text-sm text-error">{sendMutation.error.message}</p>}
              <div className="flex justify-end gap-2">
                <button onClick={() => { sendMutation.reset(); setShowCompose(false); setComposeBody(''); setComposeSubject(''); setComposeTo(''); }} className="rounded-lg border border-outline-variant px-4 py-2 text-sm text-on-surface-variant hover:bg-surface-container-low">Discard</button>
                <button
                  onClick={() => {
                    if (!composeTo.trim() || !composeSubject.trim() || !composeBody.trim()) return;
                    // New emails have no thread yet; the send API opens a thread when threadId is empty.
                    sendMutation.mutate(
                      { threadId: '', to: composeTo.trim(), subject: composeSubject, body: composeBody },
                      {
                        onSuccess: () => {
                          setShowCompose(false);
                          setComposeBody('');
                          setComposeSubject('');
                          setComposeTo('');
                        },
                      }
                    );
                  }}
                  disabled={!composeTo.trim() || !composeSubject.trim() || !composeBody.trim() || sendMutation.isPending}
                  className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-primary/90 disabled:opacity-50"
                ><Send className="h-3.5 w-3.5" />{sendMutation.isPending ? 'Sending...' : 'Send'}</button>
              </div>
            </fieldset>
          </div>
        </div>
      ) : null}
    </div>
    </CRMModuleShell>
  );
}
