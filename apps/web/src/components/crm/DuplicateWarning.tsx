'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * What the gated duplicate check returns for a match the caller may read. A
 * match the caller may NOT read is never described here: it collapses to the
 * boolean below, with no id, name or email.
 */
interface Duplicate {
  recordId: string;
  score: number;
  ruleName?: string;
}

interface DuplicateWarningProps {
  email?: string;
  phone?: string;
  firstName?: string;
  lastName?: string;
  type: 'contact' | 'lead';
}

export function DuplicateWarning({ email, phone, firstName, lastName, type }: DuplicateWarningProps) {
  const [duplicates, setDuplicates] = useState<Duplicate[]>([]);
  const [hasUnreadable, setHasUnreadable] = useState(false);
  const [checking, setChecking] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const hasInput = email || phone || (firstName && lastName);
    if (!hasInput) {
      setDuplicates([]);
      setHasUnreadable(false);
      return;
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      setChecking(true);
      try {
        const recordData: Record<string, string> = {};
        if (email) recordData.email = email;
        if (phone) recordData.phone = phone;
        if (firstName) recordData.firstName = firstName;
        if (lastName) recordData.lastName = lastName;
        const res = await fetch('/api/crm/duplicates/check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ module: type, recordData }),
        });
        if (!res.ok) {
          setDuplicates([]);
          setHasUnreadable(false);
          return;
        }
        const data = await res.json();
        setDuplicates(data?.data?.matches ?? []);
        setHasUnreadable(Boolean(data?.data?.hasUnreadableMatches));
      } catch {
        setDuplicates([]);
        setHasUnreadable(false);
      } finally {
        setChecking(false);
      }
    }, 400);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [email, phone, firstName, lastName, type]);

  if (checking) return <p className="mt-1 text-xs text-on-surface-variant">Checking for duplicates...</p>;
  if (duplicates.length === 0 && !hasUnreadable) return null;
  if (duplicates.length === 0) {
    // The check found a match this caller may not read. That is all it says.
    return (
      <p className="mt-2 rounded-lg border border-warning/30 bg-warning-container p-3 text-xs text-on-warning-container">
        A matching record exists that you cannot see.
      </p>
    );
  }

  return (
    <div className="mt-2 rounded-lg border border-warning/30 bg-warning-container p-3">
      <div className="mb-2 flex items-center gap-2">
        <span className="text-warning">⚠️</span>
        <p className="text-sm font-medium text-on-warning-container">
          {duplicates.length} possible duplicate{duplicates.length > 1 ? 's' : ''} found
        </p>
      </div>
      <div className="space-y-1">
        {duplicates.map((dup) => (
          <a
            key={dup.recordId}
            href={`/${type === 'contact' ? 'contacts' : 'leads'}/${dup.recordId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-between rounded border border-warning/30 bg-surface p-2 text-xs transition-colors hover:border-warning/40"
          >
            <span className="font-medium text-on-surface">{dup.ruleName ?? 'Possible duplicate'}</span>
            <span className="font-medium text-warning">{dup.score}% match</span>
          </a>
        ))}
      </div>
      {hasUnreadable && (
        <p className="mt-2 text-xs text-on-warning-container">A matching record also exists that you cannot see.</p>
      )}
      <p className="mt-2 text-xs text-warning">Review these before creating a new record</p>
    </div>
  );
}
