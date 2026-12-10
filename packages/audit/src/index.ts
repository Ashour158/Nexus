/**
 * Audit Log Pipeline — Publish audit events to Kafka for downstream processing.
 */

import { Kafka, type Producer } from 'kafkajs';
import { randomUUID } from 'node:crypto';

export type AuditActorType = 'user' | 'service' | 'system' | 'anonymous';

export interface AuditEvent {
  id: string;
  timestamp: string;
  action: string;
  resource: string;
  resourceId: string;
  actorId: string;
  actorType: AuditActorType;
  tenantId: string;
  changes?: Record<string, { old: unknown; new: unknown }>;
  metadata?: Record<string, unknown>;
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
}

export const AUDIT_TOPIC = 'nexus.compliance.audit';
export type AuditStrictness = 'warn' | 'strict';

const OPERATION_STRICTNESS_ENV: Record<string, string> = {
  'cpq.transition.reconcile': 'AUDIT_STRICTNESS_CPQ_RECONCILE',
  'quoteProjection.replay': 'AUDIT_STRICTNESS_QUOTE_PROJECTION_REPLAY',
  'financeTimeline.replay': 'AUDIT_STRICTNESS_FINANCE_TIMELINE_REPLAY',
};

export interface InternalOperationAuditInput {
  tenantId: string | null | undefined;
  operatorId: string | null | undefined;
  operationType: string;
  operationId: string;
  dryRun?: boolean;
  executed?: boolean;
  reason?: string;
  filters?: Record<string, unknown>;
  counts?: Record<string, unknown>;
  status?: string;
  warnings?: unknown[];
  errors?: unknown[];
  correlationId?: string | null;
  startedAt?: string;
  completedAt?: string;
  sourceService: string;
  targetProjection?: string;
  targetDomain?: string;
  sourceEventIds?: string[];
  [key: string]: unknown;
}

type AuditProducer = {
  publish(topic: string, event: Record<string, unknown>): Promise<void>;
};

export class AuditRequiredError extends Error {
  code = 'AUDIT_REQUIRED_FAILED';

  constructor(message: string) {
    super(message);
    this.name = 'AuditRequiredError';
  }
}

export interface InternalOperationAuditPublishResult {
  published: boolean;
  strictness: AuditStrictness;
  event?: AuditEvent;
  warning?: string;
}

function stringArray(values: unknown[] | undefined): string[] {
  return (values ?? []).filter((value): value is string => typeof value === 'string' && value.length > 0);
}

function actorTypeFor(operatorId: string): AuditEvent['actorType'] {
  return operatorId === 'system' ? 'system' : 'service';
}

function normalizeStrictness(
  value: string | undefined,
  source: string,
  warn: (message: string) => void
): AuditStrictness | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'warn' || normalized === 'strict') return normalized;
  warn(`Invalid ${source}="${value}". Falling back to warn audit strictness.`);
  return 'warn';
}

export function resolveAuditStrictness(
  operationType: string,
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = (message) => console.warn(message)
): AuditStrictness {
  const operationEnvKey = OPERATION_STRICTNESS_ENV[operationType];
  const operationValue = operationEnvKey
    ? normalizeStrictness(env[operationEnvKey], operationEnvKey, warn)
    : null;
  if (operationValue) return operationValue;

  const defaultValue = normalizeStrictness(env.AUDIT_STRICTNESS_DEFAULT, 'AUDIT_STRICTNESS_DEFAULT', warn);
  return defaultValue ?? 'warn';
}

export function createInternalOperationAuditEvent(input: InternalOperationAuditInput): AuditEvent {
  const actorId = input.operatorId && input.operatorId.trim().length > 0 ? input.operatorId : 'system';
  const metadata: Record<string, unknown> = {
    operationType: input.operationType,
    operationId: input.operationId,
    dryRun: input.dryRun ?? false,
    executed: input.executed ?? false,
    reason: input.reason ?? null,
    filters: input.filters ?? {},
    counts: input.counts ?? {},
    status: input.status ?? 'unknown',
    warnings: stringArray(input.warnings),
    errors: stringArray(input.errors),
    correlationId: input.correlationId ?? null,
    startedAt: input.startedAt ?? null,
    completedAt: input.completedAt ?? null,
    sourceService: input.sourceService,
    targetProjection: input.targetProjection ?? null,
    targetDomain: input.targetDomain ?? null,
    sourceEventIds: stringArray(input.sourceEventIds),
  };

  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    action: input.operationType,
    resource: 'internal_operation',
    resourceId: input.operationId,
    actorId,
    actorType: actorTypeFor(actorId),
    tenantId: input.tenantId && input.tenantId.trim().length > 0 ? input.tenantId : 'system',
    metadata,
    correlationId: input.correlationId ?? undefined,
  } as AuditEvent;
}

export async function publishInternalOperationAudit(
  producer: AuditProducer,
  input: InternalOperationAuditInput
): Promise<AuditEvent> {
  const event = createInternalOperationAuditEvent(input);
  await producer.publish(AUDIT_TOPIC, {
    type: 'internal.operation.audited',
    correlationId: input.correlationId ?? undefined,
    ...event,
  });
  return event;
}

export async function publishInternalOperationAuditWithPolicy(
  producer: AuditProducer,
  input: InternalOperationAuditInput,
  options?: { strictness?: AuditStrictness }
): Promise<InternalOperationAuditPublishResult> {
  const strictness = options?.strictness ?? resolveAuditStrictness(input.operationType);
  try {
    const event = await publishInternalOperationAudit(producer, input);
    return { published: true, strictness, event };
  } catch (error) {
    const warning = `Audit publish failed: ${error instanceof Error ? error.message : String(error)}`;
    if (strictness === 'strict') {
      throw new AuditRequiredError(warning);
    }
    return { published: false, strictness, warning };
  }
}

export class AuditLogger {
  private producer: Producer;
  private topic: string;

  constructor(kafka: Kafka, topic = 'audit.events') {
    this.producer = kafka.producer();
    this.topic = topic;
  }

  async connect(): Promise<void> {
    await this.producer.connect();
  }

  async disconnect(): Promise<void> {
    await this.producer.disconnect();
  }

  async log(event: AuditEvent): Promise<void> {
    await this.producer.send({
      topic: this.topic,
      messages: [
        {
          key: event.tenantId,
          value: JSON.stringify(event),
          headers: {
            'x-actor-id': event.actorId,
            'x-tenant-id': event.tenantId,
            'x-action': event.action,
          },
        },
      ],
    });
  }
}

/**
 * Fastify hook that logs mutating HTTP requests as audit events.
 *
 * Fixed fields that made earlier audit rows unusable as evidence:
 *   - actorId read `request.user.id`, but the JWT payload carries the subject as
 *     `sub`, so every row said "anonymous".
 *   - tenantId came from the `x-tenant-id` REQUEST HEADER, which the caller
 *     controls. An audit row must attribute to the tenant in the signed token,
 *     otherwise anyone can file their writes under another tenant.
 *   - `action` embedded the raw URL, so path params (record ids, emails) leaked
 *     into the audit log and every row got its own action label.
 *
 * Prefer the shared `createService` hook (packages/service-utils/audit-trail.ts)
 * which does this for every service; this export remains for services that wire
 * their own audit producer.
 */
export function auditHook(auditLogger: AuditLogger) {
  return async (request: Record<string, unknown>, reply: Record<string, unknown>) => {
    const user = request.user as { sub?: string; tenantId?: string } | undefined;
    const method = String(request.method ?? '').toUpperCase();
    const routeOptions = request.routeOptions as { url?: string } | undefined;
    const url = String(routeOptions?.url ?? request.url ?? '');
    const path = url.split('?')[0] ?? '';
    const segments = path.split('/').filter((segment) => segment.length > 0);
    if (segments[0] === 'api') segments.shift();
    if (segments[0] && /^v\d+$/.test(segments[0] as string)) segments.shift();
    const params = (request.params ?? {}) as Record<string, unknown>;

    const event: AuditEvent = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      action: `${method.toLowerCase()} ${url}`,
      resource: segments[0] ?? 'unknown',
      resourceId: typeof params.id === 'string' ? params.id : '',
      actorId: user?.sub ?? 'anonymous',
      actorType: user?.sub ? 'user' : 'anonymous',
      tenantId: user?.tenantId ?? 'system',
      ipAddress: typeof request.ip === 'string' ? request.ip : '',
      userAgent: String((request.headers as Record<string, unknown>)?.['user-agent'] ?? ''),
      correlationId: typeof request.id === 'string' ? request.id : undefined,
      metadata: {
        statusCode: (reply as { statusCode?: number }).statusCode,
      },
    };

    try {
      await auditLogger.log(event);
    } catch (err) {
      console.error('Audit log failed:', (err as Error).message);
    }
  };
}
