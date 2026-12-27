'use client';

import { useState } from 'react';
import { PermissionDenied } from '@/components/ui/permission-denied';
import Link from 'next/link';
import { ChevronLeft, ChevronRight, LifeBuoy, Settings } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import { FilterBar } from '@/components/ui/filter-bar';
import {
  CRMEmptyState,
  CRMErrorState,
  CRMModuleShell,
  CRMPageHeader,
  CRMToolbar,
} from '@/components/ui/crm';
import { EditableSelectCell } from '@/components/ui/editable-cell';
import { SavedViewsControl } from '@/components/crm/SavedViewsControl';
import { BulkWorkButton } from '@/components/crm/BulkWorkButton';
import { ExportButton } from '@/components/export/ExportButton';
import { Avatar } from '@/components/ui/avatar';
import { CreateTicketModal } from '@/components/tickets/create-ticket-modal';
import { TicketStatusPill, TicketPriorityPill, SlaBreachBadge } from '@/components/tickets/ticket-pills';
import { memberLabel } from '@/components/tickets/assignee-picker';
import { useUsers } from '@/hooks/use-users';
import { useAuthStore } from '@/stores/auth.store';
import { formatDateTime } from '@/lib/format';
import {
  useTickets,
  useUpdateTicket,
  useTransitionTicket,
  allowedNextStatuses,
  TICKET_STATUSES,
  TICKET_PRIORITIES,
  type Ticket,
  type TicketStatus,
  type TicketPriority,
} from '@/hooks/use-tickets';

const PAGE_SIZE = 25;

export default function TicketsPage() {
  const canRead = useAuthStore((s) => s.hasPermission('tickets:read'));
  return canRead ? <TicketRegister /> : <PermissionDenied permission="tickets:read" />;
}

function TicketRegister() {
  const canUpdate = useAuthStore((s) => s.hasPermission('tickets:update'));
  const canExport = useAuthStore(s => s.hasPermission('data:export'));
  const canManageSla = useAuthStore((s) => s.hasPermission('settings:update'));
  const canCreate = useAuthStore((s) => s.hasPermission('tickets:create'));

  const [status, setStatus] = useState('');
  const [priority, setPriority] = useState('');
  const [assigneeId, setAssigneeId] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);

  const usersQuery = useUsers({ limit: 200 });
  const users = usersQuery.data?.data ?? [];
  const userName = (id?: string | null) => {
    if (!id) return '—';
    const u = users.find((x) => x.id === id);
    return u ? memberLabel(u) : 'Team member';
  };

  const ticketsQuery = useTickets({
    status: (status || undefined) as Ticket['status'] | undefined,
    priority: (priority || undefined) as Ticket['priority'] | undefined,
    assigneeId: assigneeId || undefined,
    search: search || undefined,
    page,
    limit: PAGE_SIZE,
  });

  const updateTicket = useUpdateTicket();
  const transitionTicket = useTransitionTicket();

  const rows = ticketsQuery.data ?? [];
  const hasMore = rows.length === PAGE_SIZE;

  return (
    <CRMModuleShell>
      <CRMPageHeader
        icon={LifeBuoy}
        title="Tickets"
        description="Track support cases, SLAs, and customer conversations"
        actions={<div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <BulkWorkButton module="tickets" rows={rows} />
          {canExport && <ExportButton module="tickets" visible={rows} filters={{ status, priority, assigneeId, search }} />}
          <SavedViewsControl
            entityType="ticket"
            currentFilters={{ status, priority, assigneeId, search }}
            onApply={(f) => {
              setStatus(typeof f.status === 'string' ? f.status : '');
              setPriority(typeof f.priority === 'string' ? f.priority : '');
              setAssigneeId(typeof f.assigneeId === 'string' ? f.assigneeId : '');
              setSearch(typeof f.search === 'string' ? f.search : '');
              setPage(1);
            }}
          />
          {canManageSla ? (
            <Link href="/tickets/sla-policies">
              <Button type="button" variant="outline">
                <Settings className="h-4 w-4" /> SLA policies
              </Button>
            </Link>
          ) : null}
          {canCreate && <Button type="button" onClick={() => setCreateOpen(true)}>New ticket</Button>}
        </div>}
      />

      <div className="min-w-0 max-w-full space-y-4 overflow-x-auto">
        <CRMToolbar><div className="min-w-0 w-full [&_select]:max-w-full [&_input]:min-w-0 [&>div]:flex-wrap"><FilterBar
          searchPlaceholder="Search by subject, number, description…"
          searchValue={search}
          onSearchChange={(v) => {
            setSearch(v);
            setPage(1);
          }}
          onRefresh={() => ticketsQuery.refetch()}
          filters={[
            {
              label: 'Status',
              value: status,
              options: [
                { label: 'All Statuses', value: '' },
                ...TICKET_STATUSES.map((s) => ({ label: s.replace('_', ' '), value: s })),
              ],
              onChange: (v) => {
                setStatus(v);
                setPage(1);
              },
            },
            {
              label: 'Priority',
              value: priority,
              options: [
                { label: 'All Priorities', value: '' },
                ...TICKET_PRIORITIES.map((p) => ({ label: p, value: p })),
              ],
              onChange: (v) => {
                setPriority(v);
                setPage(1);
              },
            },
            {
              label: 'Assignee',
              value: assigneeId,
              options: [
                { label: 'All Assignees', value: '' },
                ...users.map((u) => ({ label: memberLabel(u), value: u.id })),
              ],
              onChange: (v) => {
                setAssigneeId(v);
                setPage(1);
              },
            },
          ]}
        /></div></CRMToolbar>

        {ticketsQuery.isError ? (
          <CRMErrorState title="Failed to load tickets." description="Try refreshing." />
        ) : null}

        <DataTable
          data={rows}
          keyExtractor={(row) => row.id}
          loading={ticketsQuery.isLoading}
          columns={[
            {
              key: 'number',
              header: 'Ticket',
              cell: (row) => (
                <Link
                  href={`/tickets/${row.id}`}
                  className="font-medium hover:text-primary hover:underline"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {row.number}
                </Link>
              ),
            },
            {
              key: 'subject',
              header: 'Subject',
              cell: (row) => (
                <div className="flex items-center gap-2">
                  <Link
                    href={`/tickets/${row.id}`}
                    className="line-clamp-1 max-w-md hover:underline"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {row.subject}
                  </Link>
                  <SlaBreachBadge breached={row.slaBreached} />
                </div>
              ),
            },
            {
              key: 'status',
              header: 'Status',
              align: 'center',
              cell: (row) => {
                if (!canUpdate) return <TicketStatusPill status={row.status} />;
                const options = Array.from(new Set([row.status, ...allowedNextStatuses(row.status).filter(s => s !== 'RESOLVED' && s !== 'CLOSED')])).map(
                  (s) => ({ label: s.replace('_', ' '), value: s })
                );
                return (
                  <EditableSelectCell<TicketStatus>
                    value={row.status}
                    options={options}
                    onSave={(v) => {
                      if (v !== row.status) transitionTicket.mutate({ id: row.id, status: v, expectedUpdatedAt: row.updatedAt });
                    }}
                  >
                    <TicketStatusPill status={row.status} />
                  </EditableSelectCell>
                );
              },
            },
            {
              key: 'priority',
              header: 'Priority',
              align: 'center',
              cell: (row) => !canUpdate ? <TicketPriorityPill priority={row.priority} /> : (
                <EditableSelectCell<TicketPriority>
                  value={row.priority}
                  options={TICKET_PRIORITIES.map((p) => ({ label: p, value: p }))}
                  onSave={(v) => {
                    if (v !== row.priority) updateTicket.mutate({ id: row.id, data: { priority: v } });
                  }}
                >
                  <TicketPriorityPill priority={row.priority} />
                </EditableSelectCell>
              ),
            },
            {
              key: 'assignee',
              header: 'Assignee',
              cell: (row) =>
                row.assigneeId ? (
                  <div className="flex items-center gap-2">
                    <Avatar name={userName(row.assigneeId)} size="sm" />
                    <span style={{ color: 'var(--text-secondary)' }}>{userName(row.assigneeId)}</span>
                  </div>
                ) : (
                  <span style={{ color: 'var(--text-muted)' }}>Unassigned</span>
                ),
            },
            {
              key: 'requester',
              header: 'Requester',
              cell: (row) => (
                <span style={{ color: 'var(--text-muted)' }}>{row.requesterEmail ?? '—'}</span>
              ),
            },
            {
              key: 'updatedAt',
              header: 'Updated',
              cell: (row) => (
                <span style={{ color: 'var(--text-muted)' }}>{formatDateTime(row.updatedAt)}</span>
              ),
            },
          ]}
          emptyState={
            <CRMEmptyState
              icon={LifeBuoy}
              title="No tickets found"
              description={canCreate ? "Adjust your filters or create a new ticket to get started." : "Adjust your filters to find tickets."}
              action={canCreate ? <Button onClick={() => setCreateOpen(true)}>New ticket</Button> : undefined}
            />
          }
        />

        {/* Length-based pagination — the list envelope's total is not surfaced
            by the shared typed client, so we page on "a full page ⇒ maybe more". */}
        {(page > 1 || hasMore) && rows.length > 0 ? (
          <div className="flex items-center justify-end gap-2">
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Page {page}
            </span>
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border disabled:opacity-40"
              style={{ borderColor: 'var(--border-color)' }}
              aria-label="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              disabled={!hasMore}
              onClick={() => setPage((p) => p + 1)}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border disabled:opacity-40"
              style={{ borderColor: 'var(--border-color)' }}
              aria-label="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        ) : null}
      </div>

      {canCreate && <CreateTicketModal open={createOpen} onClose={() => setCreateOpen(false)} />}
    </CRMModuleShell>
  );
}
