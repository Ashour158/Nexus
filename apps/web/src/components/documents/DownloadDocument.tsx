'use client';
import { useState } from 'react';
import { BASE_URLS } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';

export function DownloadDocument({ id, filename, label, className = 'underline' }: {
  id: string; filename: string; label?: string; className?: string;
}) {
  const token = useAuthStore(s => s.accessToken);
  const [busy, wait] = useState(false);
  const [error, fail] = useState('');

  async function download() {
    if (busy) return;
    wait(true);
    fail('');
    try {
      const source = BASE_URLS.storage + '/files/' + encodeURIComponent(id) + '/content';
      const sameOrigin = new URL(source, window.location.href).origin === window.location.origin;
      if (!sameOrigin && !token) return fail('Sign in again to download this file.');

      // The BFF authenticates the HttpOnly session after reload. Its refresh
      // redirects must stay on this origin. Direct storage uses a bearer only.
      const res = await fetch(source, sameOrigin ? {
        cache: 'no-store', mode: 'same-origin', credentials: 'same-origin', redirect: 'follow',
      } : {
        cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer ' + token },
      });
      if (res.status === 401) return fail('Sign in again to download this file.');
      if (res.status === 403) return fail('You no longer have access to this document.');
      const type = res.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (!res.ok || type !== 'application/octet-stream') {
        return fail('File unavailable. Refresh the record and try again.');
      }
      const url = URL.createObjectURL(await res.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename.replace(/[\\/]/g, '_');
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch {
      fail('Could not download the file. Check your connection and retry.');
    } finally {
      wait(false);
    }
  }

  return <>
    <button type="button" className={className} disabled={busy} onClick={download}>
      {busy ? 'Downloading…' : label ?? filename}
    </button>
    {error && <span role="alert" className="block text-xs text-error">{error}</span>}
  </>;
}
