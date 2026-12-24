'use client';

import { useState } from 'react';

export function QuoteDownload({ token }: { token: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  async function download() {
    setState('busy');
    try {
      const response = await fetch('/api/portal/' + encodeURIComponent(token), { cache: 'no-store' });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('application/pdf')) throw new Error();
      const blob = await response.blob();
      if (!blob.size) throw new Error();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'quote.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      setState('idle');
    } catch { setState('failed'); }
  }
  return <div>
    <a href={'/api/portal/' + encodeURIComponent(token)} download="quote.pdf" className="rounded-md border border-outline-variant px-4 py-2 text-sm font-medium"
      aria-busy={state === 'busy'} onClick={event => {
        event.preventDefault();
        if (state !== 'busy') void download();
      }}>
      {state === 'busy' ? 'Downloading…' : 'Download PDF'}
    </a>
    {state === 'failed' && <p role="alert">Could not download the quote. Retry or ask the seller for a copy.</p>}
  </div>;
}
