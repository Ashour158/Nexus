'use client';

import { useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';

interface Duplicate {
  id: string;
  type: 'CONTACT' | 'LEAD' | 'ACCOUNT';
  name: string;
  email?: string;
  company?: string;
  score: number;
}

interface DuplicateWarningProps {
  email?: string;
  phone?: string;
  country?: string;
  firstName?: string;
  lastName?: string;
  type: 'contact' | 'lead';
}

export function DuplicateWarning({ email, phone, firstName, lastName, country, type }: DuplicateWarningProps) {
  const token = useAuthStore(state => state.accessToken);
  const tenantId = useAuthStore(state => state.tenantId);
  const [duplicates, setDuplicates] = useState<Duplicate[]>([]);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setDuplicates([]);
    setChecking(false);
    setFailed(false);
    if (!(email?.trim() || phone?.trim() || (firstName?.trim() && lastName?.trim()))) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setChecking(true);
      const params = new URLSearchParams({ type });
      for (const [key, value] of Object.entries({ email, phone, firstName, lastName, country })) {
        if (value?.trim()) params.set(key, value.trim());
      }
      try {
        const response = await fetch('/api/crm/duplicates/check?' + params, {
          signal: controller.signal, cache: 'no-store',
          headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(tenantId && { 'x-tenant-id': tenantId }) },
        });
        if (!response.ok) throw new Error('Lookup unavailable');
        const json = await response.json();
        const rows: Duplicate[] = json.data?.duplicates ?? json.duplicates;
        if (!Array.isArray(rows)) throw new Error('Invalid response');
        if (!controller.signal.aborted) setDuplicates([...new Map(rows.map(row => [row.id, row])).values()]);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) setChecking(false);
      }
    }, 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [token, tenantId, email, phone, firstName, lastName, country, type]);

  if (failed) return <p role="status" className="mt-2 text-xs text-warning">Duplicate check unavailable. Review existing records before saving.</p>;
  if (checking) return <p className="mt-1 text-xs text-on-surface-variant">Checking for duplicates...</p>;
  if (duplicates.length === 0) return null;

  return (
    <div className="mt-2 rounded-lg border border-warning/30 bg-warning-container p-3">
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning" />
        <p className="text-sm font-medium text-on-warning-container">
          {duplicates.length} possible duplicate{duplicates.length > 1 ? 's' : ''} found
        </p>
      </div>
      <div className="space-y-1">
        {duplicates.map((dup) => (
          <a
            key={dup.id}
            href={`/${type === 'contact' ? 'contacts' : 'leads'}/${encodeURIComponent(dup.id)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between rounded border border-warning/30 bg-surface p-2 text-xs transition-colors hover:border-warning/40"
          >
            <span className="font-medium text-on-surface">{dup.name}</span>
            <span className="text-on-surface-variant">{dup.email}</span>
            <span className="font-medium text-warning">{dup.score}% match</span>
          </a>
        ))}
      </div>
      <p className="mt-2 text-xs text-warning">Review these before creating a new record</p>
    </div>
  );
}
