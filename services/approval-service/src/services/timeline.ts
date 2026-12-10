/**
 * Readable approval timeline.
 *
 * An approval request is a small state machine (levels, quorum, delegation,
 * escalation), and the one question people actually ask is "who has it now, and
 * what happened so far?". The stored rows answer that, but only if you can read
 * four joined tables. This renders them as one ordered, plain-text history.
 */

export interface TimelineStep {
  order: number;
  approverId: string;
  status: string;
  comment?: string | null;
  actionedAt?: Date | string | null;
  createdAt?: Date | string | null;
  quorumMode?: string | null;
  quorumSize?: number | null;
}

export interface TimelineRequest {
  id: string;
  tenantId: string;
  module: string;
  recordId: string;
  requestedBy: string;
  status: string;
  currentStep: number;
  createdAt: Date | string;
  updatedAt: Date | string;
  comment?: string | null;
  policy?: { name?: string | null; steps?: unknown } | null;
  steps: TimelineStep[];
}

export interface TimelineEvent {
  at: string;
  kind: 'requested' | 'decision' | 'pending' | 'closed';
  actor: string;
  message: string;
}

function iso(value: Date | string | null | undefined): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

const STATUS_WORD: Record<string, string> = {
  PENDING: 'has not decided yet',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  SKIPPED: 'was skipped',
  DELEGATED: 'delegated it',
};

/**
 * Build the ordered event list for a request.
 *
 * Steps are grouped by level (`order`), because that is how the engine decides
 * (a level is satisfied when its quorum is met), and each level is shown with the
 * quorum rule that applies to it.
 */
export function buildApprovalTimeline(request: TimelineRequest): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const steps = [...(request.steps ?? [])].sort(
    (a, b) => a.order - b.order || iso(a.actionedAt).localeCompare(iso(b.actionedAt))
  );

  events.push({
    at: iso(request.createdAt),
    kind: 'requested',
    actor: request.requestedBy,
    message: `Requested approval for ${request.module} ${request.recordId}${
      request.policy?.name ? ` under the policy "${request.policy.name}"` : ''
    }.`,
  });

  let lastOrder: number | null = null;
  for (const step of steps) {
    if (step.order !== lastOrder) {
      const level = steps.filter((s) => s.order === step.order);
      const mode = level[0]?.quorumMode ?? 'ALL';
      const size = level[0]?.quorumSize;
      const rule =
        mode === 'ANY'
          ? 'any one of them may decide'
          : mode === 'N_OF_M'
            ? `${size ?? level.length} of them must agree`
            : level.length > 1
              ? 'all of them must agree'
              : 'single approver';
      events.push({
        at: iso(level[0]?.createdAt ?? request.createdAt),
        kind: 'pending',
        actor: '-',
        message: `Level ${step.order + 1}: ${level.map((s) => s.approverId).join(', ')} (${rule}).`,
      });
      lastOrder = step.order;
    }

    const word = STATUS_WORD[step.status] ?? step.status.toLowerCase();
    events.push({
      at: iso(step.actionedAt ?? step.createdAt),
      kind: step.status === 'PENDING' ? 'pending' : 'decision',
      actor: step.approverId,
      message: `${step.approverId} ${word}${step.comment ? `: "${step.comment}"` : ''}.`,
    });
  }

  if (request.status !== 'PENDING') {
    events.push({
      at: iso(request.updatedAt),
      kind: 'closed',
      actor: 'system',
      message: `Request is ${request.status.toLowerCase()}.`,
    });
  }

  return events;
}

/** Plain-text rendering of the timeline, for a ticket, an email or a terminal. */
export function renderApprovalTimelineText(request: TimelineRequest): string {
  const events = buildApprovalTimeline(request);
  const lines: string[] = [];
  lines.push('Nexus approval timeline');
  lines.push('='.repeat(72));
  lines.push(`Request:    ${request.id}`);
  lines.push(`Tenant:     ${request.tenantId}`);
  lines.push(`Record:     ${request.module} ${request.recordId}`);
  lines.push(`Requested:  ${request.requestedBy} at ${iso(request.createdAt)}`);
  if (request.policy?.name) lines.push(`Policy:     ${request.policy.name}`);
  lines.push(`Status:     ${request.status}`);
  lines.push('='.repeat(72));
  lines.push('');
  for (const event of events) {
    const when = event.at ? event.at.replace('T', ' ').replace('Z', ' UTC') : '(no time recorded)';
    lines.push(`${when}  ${event.message}`);
  }
  const pending = (request.steps ?? []).filter((s) => s.status === 'PENDING');
  if (request.status === 'PENDING' && pending.length > 0) {
    lines.push('');
    lines.push(`Waiting on: ${pending.map((s) => s.approverId).join(', ')}`);
  }
  return lines.join('\n');
}
