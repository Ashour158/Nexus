'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { TableSkeleton } from '@/components/ui/skeleton';
import { useCadence } from '@/hooks/use-cadences';
import { useQuery } from '@tanstack/react-query';
import type { Cadence } from '@/hooks/use-cadences';
import { apiClients } from '@/lib/api-client';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';

export default function EnrollPage() {
  const { id } = useParams<{ id: string }>();
  const manage = useAuthStore(s => s.hasPermission('settings:read') && s.hasPermission('settings:update'));
  const scope = useAuthStore(s => [s.tenantId, s.userId, ...s.permissions].join('/'));
  if (!manage) return (
    <div className="p-6" role="alert">
      Only administrators can manage enrollment for this cadence.
      <Link href="/cadences" className="ms-2 underline">Back to cadences</Link>
    </div>
  );
  return <AuthorizedEnrollment key={scope + '/' + id} id={id} scope={scope} />;
}

function AuthorizedEnrollment({ id, scope }: { id: string; scope: string }) {
  const { data: cadence, isLoading, isError } = useCadence(id);
  const canRead = useAuthStore(s => s.hasPermission(cadence?.objectType === 'CONTACT' ? 'contacts:read' : 'leads:read'));
  if (isLoading) return <TableSkeleton rows={4} cols={3} />;
  if (isError || !cadence) return <p className="p-6" role="alert">Could not load the cadence. Check the link and try again.</p>;
  if (!canRead) return <p className="p-6" role="alert">You need access to the records targeted by this cadence.</p>;
  if (!cadence.isActive) return <p className="p-6">Activate this cadence before enrolling people.</p>;
  return <EnrollmentForm key={cadence.objectType} scope={scope} cadence={cadence} />;
}

type Candidate = {
  id: string; ownerId?: string | null; firstName?: string | null; lastName?: string | null;
  email?: string | null; accountName?: string | null; company?: string | null;
};

function EnrollmentForm({ cadence, scope }: { cadence: Cadence; scope: string }) {
  const router = useRouter();
  const { id, objectType: entityType } = cadence;
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [enrolling, setEnrolling] = useState(false);
  const [enrolledCount, setEnrolledCount] = useState<number | null>(null);
  const resource = entityType === 'CONTACT' ? 'contacts' : 'leads';
  const candidates = useQuery({
    queryKey: ['enrollment-candidates', scope, id, resource, search],
    queryFn: () => apiClients[resource].get<{ data: Candidate[] }>('/' + resource, {
      params: { search: search.trim() || undefined, page: 1, limit: 50 },
    }),
  });
  const items = candidates.data?.data ?? [];

  const toggle = (contactId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(contactId)) next.delete(contactId);
      else next.add(contactId);
      return next;
    });
  };

  async function handleEnroll() {
    if (selectedIds.size === 0) {
      notify.error('Select at least one contact or lead');
      return;
    }
    if (enrolling) return;
    setEnrolling(true);
    let success = 0;
    const failed = new Set<string>();
    // Cadence enrollment contract (cadence-service /enrollments):
    // { cadenceId, objectType, objectId, ownerId }. Resolve ownerId from the
    // loaded record; skip any selection missing an owner.
    const byId = new Map(
      items.map((i) => [i.id, i as { id: string; ownerId?: string | null }])
    );
    for (const objectId of selectedIds) {
      const ownerId = byId.get(objectId)?.ownerId ?? undefined;
      if (!ownerId) {
        failed.add(objectId);
        continue;
      }
      try {
        await apiClients.cadence.post(`/enrollments`, {
          cadenceId: id,
          objectType: entityType,
          objectId,
          ownerId,
        });
        success++;
      } catch {
        failed.add(objectId);
      }
    }
    setEnrolling(false);
    setEnrolledCount(failed.size ? null : success);
    if (success > 0) {
      notify.success(`Enrolled ${success} ${entityType.toLowerCase()}s`);
    }
    setSelectedIds(failed);
    if (failed.size > 0) {
      notify.error(`Failed to enroll ${failed.size} ${entityType.toLowerCase()}s`);
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <header>
        <div className="text-sm text-on-surface-variant">
          <Link href={`/cadences/${id}`} className="hover:text-on-surface">
            {cadence.name}
          </Link>
          <span> / </span>
          <span>Enroll</span>
        </div>
        <h1 className="mt-1 text-2xl font-semibold text-on-surface">
          Enroll in {cadence.name}
        </h1>
        <p className="text-sm text-on-surface-variant">
          Select {entityType.toLowerCase()}s to add to this cadence.
        </p>
      </header>

      {enrolledCount !== null && (
        <div className="rounded-lg border border-success/30 bg-success-container p-4 text-sm text-on-success-container">
          <p className="font-medium">Enrollment complete</p>
          <p>{enrolledCount} {entityType.toLowerCase()}s enrolled successfully.</p>
          <Button
            type="button"
            variant="secondary"
            className="mt-2"
            onClick={() => router.push(`/cadences/${id}`)}
          >
            Back to cadence
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <input
          value={search}
          disabled={enrolling}
          onChange={(e) => { setSearch(e.target.value); setSelectedIds(new Set()); }}
          aria-label={`Search ${resource}`}
          placeholder={`Search ${entityType.toLowerCase()}s...`}
          className="h-9 rounded-lg border border-outline-variant px-3 text-sm"
        />
        <div className="ms-auto text-sm text-on-surface-variant">
          {selectedIds.size} selected
        </div>
      </div>

      <section className="overflow-hidden rounded-lg border border-outline-variant bg-surface">
        {candidates.isError ? (
          <p role="alert" className="p-6">Could not load {resource}. Try again shortly.</p>
        ) : candidates.isLoading ? (
          <TableSkeleton rows={6} cols={3} />
        ) : items.length === 0 ? (
          <div className="p-8 text-center text-sm text-on-surface-variant">
            No {entityType.toLowerCase()}s found.
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-surface-container-low text-start text-xs uppercase tracking-wide text-on-surface-variant">
              <tr>
                <th className="px-4 py-3">
                  <input
                    type="checkbox"
                    disabled={enrolling}
                    checked={selectedIds.size === items.length && items.length > 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedIds(new Set(items.map((i) => i.id)));
                      } else {
                        setSelectedIds(new Set());
                      }
                    }}
                  />
                </th>
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Email</th>
                <th className="px-4 py-3">Company</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-outline-variant">
              {items.map((item) => {
                const record = item;
                const name = `${record.firstName ?? ''} ${record.lastName ?? ''}`;
                const email = record.email ?? '—';
                const company =
                  entityType === 'CONTACT'
                    ? record.accountName ?? '—'
                    : record.company ?? '—';
                return (
                  <tr key={item.id} className="hover:bg-surface-container-low">
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                    disabled={enrolling}
                        checked={selectedIds.has(item.id)}
                        onChange={() => toggle(item.id)}
                      />
                    </td>
                    <td className="px-4 py-3 font-medium text-on-surface">{name.trim() || '—'}</td>
                    <td className="px-4 py-3 text-on-surface-variant">{email}</td>
                    <td className="px-4 py-3 text-on-surface-variant">{company}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <div className="flex gap-3">
        <Button
          type="button"
          onClick={handleEnroll}
          disabled={enrolling || selectedIds.size === 0}
        >
          {enrolling ? 'Enrolling…' : `Enroll ${selectedIds.size} ${entityType.toLowerCase()}s`}
        </Button>
        <Button type="button" variant="secondary" onClick={() => router.back()}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
