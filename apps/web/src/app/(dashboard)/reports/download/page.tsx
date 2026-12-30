'use client';

import { useEffect,useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';
import { Button } from '@/components/ui/button';

export default function ReportDownload() {
  const [preferred,setPreferred]=useState<string>();
  useEffect(()=>{setPreferred(new URLSearchParams(window.location.search).get('format')??'xlsx');},[]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function download(format: 'csv' | 'xlsx') {
    setBusy(true);
    setMessage('');
    try {
      const query = new URLSearchParams(window.location.search);
      const id = query.get('id') ?? '';
      const token = useAuthStore.getState().accessToken;
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error();
      const params = new URLSearchParams({ format, run: query.get('run') ?? '', model: query.get('model') ?? '' });
      const res = await fetch('/api/reporting/saved-reports/deliveries/' + id + '?' + params, {
        headers: token?{ authorization: 'Bearer ' + token }:{}, cache:'no-store', redirect:'error',
      });
      if (!res.ok || !res.headers.get('content-disposition')?.includes('attachment')) throw Error();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await res.blob());
      link.download = 'scheduled-report.' + format;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      setMessage('Download started.');
    } catch {
      setMessage('Report unavailable. Check that you signed in as the recipient and used the latest link.');
    } finally { setBusy(false); }
  }
  return <div className="mx-auto max-w-xl space-y-4 p-6">
    <h1 className="text-xl font-semibold">Scheduled report</h1>
    <p>Downloads use current records and permissions. Links expire at the next run or after seven days.</p>
    <div className="flex gap-3">
      <Button variant={preferred==='csv'?'secondary':'primary'} disabled={busy} onClick={() => void download('xlsx')}>Download Excel</Button>
      <Button variant={preferred==='csv'?'primary':'secondary'} disabled={busy} onClick={() => void download('csv')}>Download CSV</Button>
    </div>
    <p role="status">{busy ? 'Checking access…' : message}</p>
  </div>;
}
