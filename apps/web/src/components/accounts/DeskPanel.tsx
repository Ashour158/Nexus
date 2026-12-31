'use client';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useDeskLabels } from './desk-labels';
import { api } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

type Summary = {
  contacts?: { id: string; name: string }[];
  review?: { accepted: number; declined: number; pending: number; oldest?: string };
  connected: boolean;
  pending?: { intentId: string; createdAt: string }[];
  serviceCase?: boolean;
  conversation?: boolean;
  reply?: boolean;
  expiresAt?: string;
  create: boolean;
  referrals: boolean;
  priorities?: { priority: string; count: number }[];
  total: number;
  asOf: string;
  cases: { id: string; number: string | number; priority: string; status: string; updatedAt: string }[];
};
type Referral = {
  id: string; createdAt: string; updatedAt?: string; dealId?: string; status?: 'ACCEPTED' | 'DECLINED';
  evidence?: { buyer: string | null; caseNumber: string; requestedAt: string; excerpt: string } | null;
};
const field = 'rounded-md border border-outline-variant bg-surface p-2';
const action = 'rounded-md bg-primary px-3 py-2 text-on-primary disabled:opacity-50';

function deskFailure(t: ReturnType<typeof useDeskLabels>['t'], error: unknown, fallback: string) {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  switch (status) {
    case 401: return t('Sign in again to check Desk access.');
    case 403: return t('Your access to Desk history is restricted.');
    case 404: return t('Desk could not find this record.');
    case 409: return t('This action conflicts with an earlier request. Refresh and check the existing record before retrying.');
    case 422: return t('Desk could not accept these details. Check the request before retrying.');
    case 502:
    case 503:
    case 504: return t('Desk is temporarily unavailable.');
    default: return fallback;
  }
}

export function DeskPanel(props: Parameters<typeof ScopedDeskPanel>[0]) {
  const tenant = useAuthStore((s) => s.tenantId);
  const actor = useAuthStore((s) => s.userId);
  return <ScopedDeskPanel key={JSON.stringify([tenant, actor, props.accountId])} {...props} />;
}

function ScopedDeskPanel({
  accountId,
  accountName,
  deals,
  intakeOnly = false,
  reportOnly = false,
}: {
  intakeOnly?: boolean;
  reportOnly?: boolean;
  accountId: string;
  accountName?: string;
  deals: { id: string; name: string; ownerId?: string | null; amount?: string | number | null; currency?: string | null; status?: string }[];
}) {
  const actor = useAuthStore((s) => s.userId);
  const tenant = useAuthStore((s) => s.tenantId);
  const { t, ar, locale, code } = useDeskLabels();
  const quotes = useAuthStore((s) => s.hasPermission('quotes:read'));
  const create = useAuthStore((s) => s.hasPermission('tickets:create')) || intakeOnly;
  const canReply = useAuthStore((s) => s.hasPermission('tickets:update'));
  const canDisconnect = useAuthStore((s) => s.hasPermission('integrations:manage'));
  const draft = useRef<HTMLFormElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  const review = useAuthStore((s) => s.hasPermission('deals:update'));
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [contactId, selectContact] = useState('');
  const person = contactId ? { contactId } : {};
  const suffix = contactId ? 'contactId=' + encodeURIComponent(contactId) : '';
  const key = ['desk', tenant, actor, accountId, ...(intakeOnly ? ['intake'] : []), ...(contactId ? ['contact', contactId] : [])];
  const url = '/accounts/' + encodeURIComponent(accountId) + '/desk' + (intakeOnly ? '/intake' : '');
  const [blocked, setBlocked] = useState(false);
  const options = { enabled: !blocked && !disconnected, retry: false, gcTime: 0, refetchInterval: 30000 } as const;
  const summary = useQuery({
    ...options,
    queryKey: [...key, page],
    queryFn: ({ signal }) =>
      api.get<Summary>(url + '?page=' + page + (suffix ? '&' + suffix : ''), { signal }),
  });
  const queue = useQuery({
    ...options,
    queryKey: [...key, 'referrals'],
    enabled: options.enabled && !reportOnly && review && !!summary.data?.referrals && summary.isSuccess,
    queryFn: ({ signal }) =>
      api.get<Referral[]>(url + '/referrals' + (suffix ? '?' + suffix : ''), { signal }),
  });
  const data = summary.data;
  useEffect(() => {
    if (summary.isError) setNotice('');
  }, [summary.isError]);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const deadline = data?.expiresAt;
    if (!deadline) return;
    function expire() {
      setExpired(Date.parse(deadline!) <= Date.now());
    }
    expire();
    const interval = setInterval(expire, 1000);
    return () => clearInterval(interval);
  }, [data?.expiresAt]);
  async function disconnect() {
    setBusy(true);
    try {
      await api.post(url + '/disconnect', { confirmAccountId: accountId });
      setDisconnected(true);
    } catch {
      setNotice(t('Disconnect not confirmed. Refresh before retrying.'));
    } finally {
      setBusy(false);
    }
  }
  async function recover(intentId: string) {
    setBusy(true);
    try {
      const result = await api.post<{ case: { number: string | number } }>(url + '/recover', {
        ...person,
        intentId,
      });
      const storageKey = JSON.stringify(key);
      if (sessionStorage.getItem(storageKey) === intentId) {
        sessionStorage.removeItem(storageKey);
        draft.current?.reset();
      }
      setNotice(ar ? 'تم تأكيد التذكرة ' + result.case.number + '.' : 'Desk case ' + result.case.number + ' confirmed.');
      await summary.refetch();
    } catch {
      setNotice(t('No confirmation available. Ask support to reconcile before filing again.'));
    } finally {
      setBusy(false);
    }
  }
  async function submit(form: HTMLFormElement) {
    setBusy(true);
    const storageKey = JSON.stringify(key);
    try {
      const intentId = sessionStorage.getItem(storageKey) ?? crypto.randomUUID();
      sessionStorage.setItem(storageKey, intentId);
      const result = await api.post<{ case: { number: string | number } }>(url, {
        ...person,
        ...Object.fromEntries(new FormData(form)),
        intentId,
      });
      sessionStorage.removeItem(storageKey);
      form.reset();
      setNotice(ar ? 'تم تأكيد التذكرة ' + result.case.number + '.' : 'Desk case ' + result.case.number + ' confirmed.');
      setPage(1);
      await summary.refetch();
    } catch (error) {
      setNotice(deskFailure(t, error,
        t('Case not confirmed. Retry the same details in this tab. Check with support before submitting another case.'),
      ));
      await summary.refetch();
    } finally {
      setBusy(false);
    }
  }
  async function decide(id: string, dealId: string) {
    setBusy(true);
    try {
      await api.patch(
        url + '/referrals/' + encodeURIComponent(id) + (suffix ? '?' + suffix : ''),
        dealId ? { status: 'ACCEPTED', dealId } : { status: 'DECLINED' },
      );
      setNotice(dealId ? t('Referral linked to your deal.') : t('Referral declined.'));
      await Promise.all([queue.refetch(), summary.refetch()]);
    } catch (error) {
      setNotice(deskFailure(t, error, t('Decision not confirmed. Refresh and check ownership before retrying.')));
      await Promise.all([queue.refetch(), summary.refetch()]);
    } finally {
      setBusy(false);
    }
  }
  if (blocked) return (
    <p role="alert">
      {t('Your access to Desk history is restricted.')}{' '}
      <button disabled={busy} onClick={async () => {
        setBusy(true);
        setNotice('');
        try {
          const result = await summary.refetch();
          if (result.isSuccess) setBlocked(false);
        } finally { setBusy(false); }
      }}>{t('Check access')}</button>{' '}
      {contactId && <button disabled={busy} onClick={() => {
        selectContact('');
        setPage(1);
        setNotice('');
        setBlocked(false);
      }}>{t('Change contact')}</button>}
    </p>
  );
  if (expired) return <p role="status">{t('Desk access has expired. Refresh after renewal.')}</p>;
  if (disconnected)
    return <p role="status">{t('Desk disconnected for this account. Existing cases remain in Desk.')}</p>;
  const settings = canDisconnect && (
    <details>
      <summary>{t('Connection settings')}</summary>
      {data?.expiresAt && <p>{ar ? 'تنتهي صلاحية الوصول في' : 'Access expires'} {new Date(data.expiresAt).toLocaleString(locale)}.</p>}
      <p>
        {t('Disconnecting blocks CRM case and referral access for this account until a new grant is issued. Equipment sync has a separate grant. Existing cases stay in Desk. In-flight requests may finish.')}
      </p>
      <label>
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> {t('I understand this affects everyone on this account.')}
      </label>
      <button disabled={!confirm || busy} className={action} onClick={() => void disconnect()}>
        {t('Disconnect account')}
      </button>
    </details>
  );
  if (summary.isError)
    return (
      <>
        {' '}
        <p role="status">
          {contactId && (
            <button
              onClick={() => {
                selectContact('');
                setPage(1);
                setNotice('');
              }}
            >
              {t('Change contact')}
            </button>
          )}
          {deskFailure(t, summary.error, t('Desk access is unavailable or restricted.'))}{' '}
          <button onClick={() => void summary.refetch()}>{t('Retry')}</button>
        </p>
        {!reportOnly && !intakeOnly && settings}
      </>
    );
  if (!data?.connected) return reportOnly
    ? <p role="status">{summary.isLoading ? 'Checking Desk connection…' : 'No Desk connection for this account.'}</p>
    : null;
  return (
    <section aria-label="Nexus Desk" className="mb-6 space-y-3 border-b border-outline-variant pb-5 text-sm">
      {data.expiresAt && Date.parse(data.expiresAt) - Date.now() < 7 * 86400000 && (
        <p role="status" className="font-medium text-amber-800">
          {ar ? 'تنتهي صلاحية اتصال المكتب قريباً' : 'Desk connection renewal due'} · {new Date(data.expiresAt).toLocaleString(locale)}
        </p>
      )}
      {!!data.contacts?.length && (
        <label className="flex items-center gap-3">
          {t('Desk contact')}
          <select
            className={field}
            disabled={busy}
            value={contactId}
            onChange={(e) => {
              selectContact(e.target.value);
              setConfirm(false);
              setNotice('');
              setPage(1);
            }}
          >
            <option value="">{t('Choose a contact')}</option>
            {data.contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {reportOnly && (!data.contacts?.length || contactId) && (
        <section aria-label="Desk priority report" className="space-y-2">
          <p>{data.total} cases · Checked {new Date(data.asOf).toLocaleString(locale)}{' '}
            <button type="button" className="underline" onClick={() => void summary.refetch()}>Refresh</button>
          </p>
          {!data.priorities ? <p role="status">This Desk connection does not yet provide priority totals.</p>
            : data.total === 0 ? <p>No cases for this requester.</p> : (
              <table className="w-full text-left">
                <thead><tr><th scope="col">Priority</th><th scope="col">Cases</th><th scope="col">Share</th></tr></thead>
                <tbody>{data.priorities.map(row => (
                  <tr key={row.priority}>
                    <th scope="row">{code(row.priority)}</th><td>{row.count}</td>
                    <td><meter value={row.count} max={data.total} aria-label={code(row.priority)} /> {Math.round(100 * row.count / data.total)}%</td>
                  </tr>
                ))}</tbody>
              </table>
            )}
        </section>
      )}
      {!reportOnly && (!data.contacts?.length || contactId) && (
        <div key={contactId} className="space-y-3">
          {intakeOnly ? <p>{t('You can submit a request for this contact. Support history stays private.')}</p> : <>
          <h2 className="font-bold">
            Nexus Desk · {ar ? 'عدد التذاكر: ' + data.total : data.total + (data.total === 1 ? ' case' : ' cases')}
          </h2>
          <p>
            {ar ? 'آخر تحقق' : 'Checked'} {new Date(data.asOf).toLocaleTimeString(locale)} ·{' '}
            <button className="underline" onClick={() => void summary.refetch()}>
              {t('Refresh')}
            </button>
          </p>
          {review && data.review && (
            <p>
               {ar ? 'إحالات المبيعات' : 'Sales referrals'} · {data.review.pending} {ar ? 'بانتظار المراجعة' : 'awaiting review'}
              {' · '}{data.review.accepted} {ar ? 'مرتبطة بصفقات' : 'linked to deals'}
              {' · '}{data.review.declined} {ar ? 'مرفوضة' : 'declined'}
              {data.review.oldest && (
                <> · {ar ? 'قيد الانتظار منذ' : 'Waiting since'} {new Date(data.review.oldest).toLocaleDateString(locale)}</>
              )}
            </p>
          )}
          {data.cases.map((c) => (
            <div key={c.id}>
              <div className="flex flex-wrap justify-between gap-3 border-b border-outline-variant py-2">
                <strong dir="ltr">#{c.number}</strong>
                <span>{code(c.status)}</span>
                <span>{code(c.priority)}</span>
                <span>{new Date(c.updatedAt).toLocaleDateString(locale)}</span>
              </div>
              {quotes && data.serviceCase && (
                <a
                  className="me-4 underline"
                  aria-label={(ar ? 'تقدير تكلفة الخدمة للتذكرة ' : 'Service estimate for case ') + c.number}
                  href={
                    '/quotes/new?' +
                    new URLSearchParams({ deskCaseId: c.id, accountId, ...(contactId ? { contactId } : {}) })
                  }
                >
                  {t('Service estimate')}
                </a>
              )}
              {data.conversation && (
                <Conversation
                  base={url}
                  contactId={contactId}
                  caseId={c.id}
                  number={c.number}
                  canReply={!!data.reply && canReply}
                  identity={JSON.stringify(key)}
                  onDenied={setBlocked}
                />
              )}
            </div>
          ))}
          {data.priorities && (
            <section aria-label="Desk priorities">
              <strong>{ar ? 'حسب الأولوية لكل الصفحات' : 'By priority across all pages'}</strong>
              <ul className="flex flex-wrap gap-4">
                {data.priorities.map(row => <li key={row.priority}>{code(row.priority)} · {row.count}</li>)}
              </ul>
            </section>
          )}
          {data.total === 0 && <p>{t('No Desk cases for this linked requester.')}</p>}
          <div className="flex gap-4">
            {page > 1 && <button onClick={() => setPage(page - 1)}>{t('Previous')}</button>}
            {page * 10 < data.total && <button onClick={() => setPage(page + 1)}>{t('Next')}</button>}
          </div>
          </>}
          {create &&
            data.create &&
            data.pending?.map((p) => (
              <p key={p.intentId}>
                {ar ? 'طلب غير مؤكد بتاريخ' : 'Unconfirmed request from'} {new Date(p.createdAt).toLocaleString(locale)} ·{' '}
                <button disabled={busy} className="underline" onClick={() => void recover(p.intentId)}>
                  {t('Check existing case')}
                </button>
              </p>
            ))}
          {create && data.create && (
            <details>
              <summary className="cursor-pointer font-semibold">{t('Open a case in Desk')}</summary>
              <form
                ref={draft}
                className="mt-3 grid max-w-xl gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit(e.currentTarget);
                }}
              >
                <label className="grid">
                  {t('Subject')}
                  <input className={field} name="subject" minLength={3} maxLength={150} required />
                </label>
                <label className="grid">
                  {t('Details shared with Desk')}
                  <textarea className={field} name="description" maxLength={3000} required />
                </label>
                <label className="grid">
                  {t('Priority')}
                  <select className={field} name="priority" defaultValue="MEDIUM">
                    <option value="LOW">{t('Low')}</option>
                    <option value="MEDIUM">{t('Medium')}</option>
                    <option value="HIGH">{t('High')}</option>
                  </select>
                </label>
                <button className={action} disabled={busy}>
                  {t('Submit to Desk')}
                </button>
              </form>
            </details>
          )}
          {review &&
            data.referrals &&
            (queue.isError ? (
              <p>{deskFailure(t, queue.error, t('Referrals unavailable.'))} <button onClick={() => void queue.refetch()}>{t('Retry')}</button></p>
            ) : (
              queue.data?.filter(r => !r.status).map((r) => (
                <form
                  key={r.id}
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void decide(r.id, String(new FormData(e.currentTarget).get('dealId')));
                  }}
                >
                  <div className="w-full border-t pt-3">
                    <strong>{t('Desk referral')} · <bdi>{accountName}</bdi> · {new Date(r.createdAt).toLocaleString(locale)}</strong>
                    {r.evidence ? <>
                      <p><bdi>{r.evidence.buyer || (ar ? 'مشتري الحساب' : 'Account buyer')}</bdi> · {ar ? 'تذكرة' : 'Case'} <bdi>#{r.evidence.caseNumber}</bdi></p>
                      <p>{ar ? 'طلب التجديد العلني' : 'Public renewal request'} · {new Date(r.evidence.requestedAt).toLocaleString(locale)}</p>
                      <blockquote className="border-s-2 ps-2" dir="auto">{r.evidence.excerpt}…</blockquote>
                    </> : <p role="alert">{ar ? 'لا يوجد طلب حديث قابل للتحقق. اطلب إحالة جديدة قبل الربط.' : 'No current verified request. Ask for a fresh referral before linking.'}</p>}
                  </div>
                  <select disabled={!r.evidence || busy} className={field} aria-label={t('Your deal')} name="dealId" required defaultValue="">
                    <option disabled value="">
                      {t('Select your deal')}
                    </option>
                    {deals
                      .filter((d) => d.ownerId === actor && (!d.status || d.status === 'OPEN'))
                      .map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name}{d.amount != null && d.currency && <> · {Number(d.amount).toLocaleString(locale, { maximumFractionDigits: 3 })} {d.currency}</>}
                        </option>
                      ))}
                  </select>
                  <button className={action} disabled={busy || !r.evidence}>
                    {t('Accept and link')}
                  </button>
                  <button type="button" disabled={busy} onClick={() => void decide(r.id, '')}>
                    {t('Decline')}
                  </button>
                </form>
              ))
            ))}
          {review && data.referrals && queue.isSuccess && queue.data.some(r => r.status) && <details>
            <summary>{ar ? 'آخر قرارات الإحالة' : 'Recent referral decisions'}</summary>
            <ol>{queue.data.filter(r => r.status).map(r => <li key={r.id}>
              {r.status === 'ACCEPTED' ? (ar ? 'تم الربط' : 'Linked') : (ar ? 'مرفوض' : 'Declined')}
              {' · '}{new Date(r.updatedAt!).toLocaleString(locale)}
              {' · '}{ar ? 'طلب بتاريخ' : 'Requested'} {new Date(r.createdAt).toLocaleString(locale)}
              {r.dealId && <bdi> {deals.find(d => d.id === r.dealId)?.name}</bdi>}
            </li>)}</ol>
          </details>}
          <p role="status">{notice}</p>
        </div>
      )}
      {!reportOnly && settings}
      <h2 className="font-bold">{t('CRM tickets')}</h2>
    </section>
  );
}

type PublicMessage = {
  id: string;
  author: 'AGENT' | 'CUSTOMER';
  body: string;
  createdAt: string;
  attachments?: { id: string; filename: string; sizeBytes: number }[];
};
function Conversation({
  contactId,
  base,
  caseId,
  number,
  canReply,
  identity,
  onDenied,
}: {
  onDenied: (blocked: boolean) => void;
  contactId: string;
  base: string;
  caseId: string;
  number: string | number;
  canReply: boolean;
  identity: string;
}) {
  const { t, ar, locale } = useDeskLabels();
  const [open, setOpen] = useState(false);
  // Closing a conversation must retire its cached disclosure, even during a pending request.
  const [view, setView] = useState(0);
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const key = JSON.stringify([identity, 'thread', caseId]);
  const thread = useQuery({
    queryKey: [key, view, page],
    enabled: open,
    retry: false,
    gcTime: 0,
    refetchInterval: 30000,
    queryFn: ({ signal }) =>
      api.get<{ messages: PublicMessage[]; total: number }>(
        base +
          '/conversation?' +
          new URLSearchParams({
            ...(contactId ? { contactId } : {}),
            caseId,
            page: String(page),
            limit: '10',
          }),
        { signal },
      ),
  });
  useEffect(() => {
    if ((thread.error as { response?: { status?: number } } | null)?.response?.status === 403) onDenied(true);
  }, [thread.error, onDenied]);

  async function download(messageId: string, attachmentId: string) {
    setBusy(true);
    setStatus('');
    try {
      const file = await api.get<{ contentBase64: string; mimeType: string; filename: string }>(
        base +
          '/attachment?' +
          new URLSearchParams({ ...(contactId ? { contactId } : {}), caseId, messageId, attachmentId }),
      );
      const bytes = Uint8Array.from(atob(file.contentBase64), (ch) => ch.charCodeAt(0));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      const extension =
        file.mimeType === 'application/pdf' ? 'pdf' : file.mimeType === 'image/png' ? 'png' : 'jpg';
      link.download = file.filename.replace(/[^a-zA-Z0-9_-]/g, '_') + '.' + extension;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    } catch (error) {
      if ((error as { response?: { status?: number } })?.response?.status === 403) onDenied(true);
      setStatus(deskFailure(t, error, t('Attachment unavailable or restricted.')));
    } finally {
      setBusy(false);
    }
  }
  async function send(form: HTMLFormElement) {
    setBusy(true);
    try {
      const intentId = sessionStorage.getItem(key) ?? crypto.randomUUID();
      sessionStorage.setItem(key, intentId);
      await api.post(base + '/reply', {
        ...(contactId ? { contactId } : {}),
        intentId,
        caseId,
        body: new FormData(form).get('body'),
      });
      sessionStorage.removeItem(key);
      form.reset();
      setStatus(t('Public reply confirmed.'));
      setPage(1);
      await thread.refetch();
    } catch (error) {
      setStatus(deskFailure(t, error, t('Reply not confirmed. Retry with the same text in this tab.')));
      if ((error as { response?: { status?: number } })?.response?.status === 403) onDenied(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="py-2">
      <button className="underline" aria-expanded={open} onClick={() => {
        setStatus('');
        if (open) {
          setView((v) => v + 1);
          setPage(1);
        }
        setOpen(!open);
      }}>
        {t('Public conversation')} · #{number}
      </button>
      {open &&
        (thread.isError ? (
          <p role="alert">
            {deskFailure(t, thread.error, t('Conversation unavailable.'))} <button onClick={() => void thread.refetch()}>{t('Retry')}</button>
          </p>
        ) : !thread.data ? (
          <p>{t('Loading messages…')}</p>
        ) : (
          <div className="space-y-3 p-3">
            <p>{ar ? 'عدد الرسائل العامة: ' + thread.data.total + ' · الأحدث أولًا' : thread.data.total + ' public messages · Newest first'}</p>
            {thread.data.messages.map((m) => (
              <article key={m.id} className="border-s-2 border-outline-variant ps-3">
                <strong>{m.author === 'CUSTOMER' ? t('Customer') : t('Support')}</strong> ·{' '}
                {new Date(m.createdAt).toLocaleString(locale)}
                <p dir="auto" className="whitespace-pre-wrap break-words">{m.body}</p>
                {m.attachments?.map((file) => (
                  <button
                    className="underline"
                    key={file.id}
                    disabled={busy}
                    onClick={() => void download(m.id, file.id)}
                  >
                    {t('Download')} {file.filename}
                  </button>
                ))}
              </article>
            ))}
            {page > 1 && <button onClick={() => setPage(page - 1)}>{t('Newer messages')}</button>}
            {page * 10 < thread.data.total && (
              <button onClick={() => setPage(page + 1)}>{t('Older messages')}</button>
            )}
            {canReply && (
              <form
                className="grid gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send(e.currentTarget);
                }}
              >
                <label className="grid">
                  {t('Public reply visible to the customer')}
                  <textarea name="body" maxLength={3000} className={field} disabled={busy} required />
                </label>
                <button disabled={busy} className={action}>
                  {t('Send public reply')}
                </button>
              </form>
            )}
            <p role="status">{status}</p>
          </div>
        ))}
    </div>
  );
}
