'use client';

import { useRouter } from 'next/navigation';
import { CreateTicketModal } from '@/components/tickets/create-ticket-modal';
import { PermissionDenied } from '@/components/ui/permission-denied';
import { useAuthStore } from '@/stores/auth.store';

export default function NewTicketPage() {
  const router = useRouter();
  const create = useAuthStore(s => s.hasPermission('tickets:create'));
  const read = useAuthStore(s => s.hasPermission('tickets:read'));
  if (!create) return <PermissionDenied permission="tickets:create" />;
  return <section className="min-h-full space-y-5 bg-surface px-6 py-5 text-on-surface">
    <header>
      <h1 className="text-xl font-semibold">New ticket</h1>
      <p className="mt-1 text-sm text-on-surface-variant">
        Log a support request in CRM. The account and priority determine which service targets apply.
      </p>
    </header>
    <CreateTicketModal open fullPage navigateOnCreate={read} onClose={() => router.push(read ? '/tickets' : '/dashboard')} />
  </section>;
}
