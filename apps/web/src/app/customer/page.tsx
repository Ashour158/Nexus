'use client';

import { useEffect, useState } from 'react';

type Row = { id: string; orderNumber?: string; invoiceNumber?: string; subject?: string; title?: string; status?: string; total?: string; currency?: string };

export default function CustomerPage() {
  const [invite, setInvite] = useState('');
  const [session, setSession] = useState('');
  const [email, setEmail] = useState('');
  const [section, setSection] = useState('orders');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setInvite(new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '');
  }, []);
  useEffect(() => {
    if (!session) return;
    let active = true;
    async function refresh() {
      try {
        const res = await fetch('/api/customer/' + section, { cache: 'no-store', headers: { 'x-customer-session': session } });
        if (!active) return;
        if (res.status === 401) { setSession(''); setNotice('Your session has ended.'); setRows(null); return; }
        const body = await res.json();
        if (!res.ok || !Array.isArray(body.data)) throw Error();
        if (active) { setRows(body.data); setNotice(''); }
      } catch { if (active) { setRows(null); setNotice('Unable to load records. Please try again.'); } }
    }
    void refresh();
    const timer = setInterval(refresh, 30000);
    return () => { active = false; clearInterval(timer); };
  }, [session, section]);
  return <main className="mx-auto max-w-2xl space-y-5 p-6">
    <h1 className="text-2xl font-semibold">Customer portal</h1>
    {notice && <p role="status">{notice}</p>}
    {session ? <>
      <div className="flex flex-wrap gap-3">
        {['orders','invoices','tickets'].map(name => <button key={name} aria-pressed={name === section}
          className="rounded border px-3 py-2 capitalize aria-pressed:bg-primary aria-pressed:text-on-primary"
          onClick={() => { if (name !== section) { setRows(null); setSection(name); } }}>{name}</button>)}
        <button className="ml-auto underline" onClick={() => { setSession(''); setRows(null); }}>Sign out</button>
      </div>
      {!rows ? !notice && <p>Loading…</p> : rows.length === 0 ? <p>No {section} to show.</p> :
        rows.map(r => <article key={r.id} className="flex flex-wrap justify-between gap-2 border-b py-3">
          <strong>{r.orderNumber ?? r.invoiceNumber ?? r.subject ?? r.title ?? r.id}</strong>
          <span>{r.status}</span><span>{r.currency} {r.total}</span>
        </article>)}
    </> : <form key={invite} className="space-y-4" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      const password = String(new FormData(e.currentTarget).get('password'));
      setBusy(true);
      try {
        const res = await fetch('/api/customer/' + (invite ? 'accept' : 'login'), { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(invite ? { inviteToken: invite, password } : { email, password }) });
        const result = await res.json();
        if (!res.ok || !result.success) { setNotice(result.error?.message ?? 'Check the details and try again.'); return; }
        if (invite) {
          history.replaceState(null, '', '/customer');
          setEmail(result.data.email); setInvite(''); setNotice('Password set. Sign in to view your account.');
        } else { setSession(result.data.token); setNotice(''); }
      } catch { setNotice('Connection interrupted. Check your connection and try signing in.'); }
      finally { setBusy(false); }
    }}>
      {!invite && <label className="block">Email<input className="block w-full rounded border p-2" required type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} /></label>}
      <label className="block">{invite ? 'Choose a password of at least 12 characters' : 'Password'}
        <input className="block w-full rounded border p-2" required name="password" autoComplete={invite ? 'new-password' : 'current-password'} type="password" minLength={invite ? 12 : 1} maxLength={256} />
      </label>
      <button disabled={busy} className="rounded bg-primary px-4 py-2 text-on-primary">{invite ? 'Accept invitation' : 'Sign in'}</button>
    </form>}
  </main>;
}
