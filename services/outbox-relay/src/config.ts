import { z } from 'zod';

export const envSchema = z.object({
  PORT: z.string().default('3027'),
  JWT_SECRET: z.string().min(32),
  KAFKA_BROKERS: z.string().default('localhost:9092'),
  KAFKA_CLIENT_ID: z.string().default('outbox-relay'),
  POLL_INTERVAL_MS: z.coerce.number().default(5000),
  BATCH_SIZE: z.coerce.number().default(100),
  MAX_RETRIES: z.coerce.number().default(3),
  DLQ_ENABLED: z.enum(['true', 'false']).default('true'),

  DLQ_REPLAY_ENABLED: z.enum(['true', 'false']).default('false'),
  DLQ_REPLAY_BATCH_SIZE: z.coerce.number().default(100),
  DLQ_REPLAY_INTERVAL_MS: z.coerce.number().default(60000),

  AUTH_DATABASE_URL: z.string().url().optional(),
  CRM_DATABASE_URL: z.string().url().optional(),
  APPROVAL_DATABASE_URL: z.string().url().optional(),
  INTEGRATION_DATABASE_URL: z.string().url().optional(),
  REPORTING_DATABASE_URL: z.string().url().optional(),
  TERRITORY_DATABASE_URL: z.string().url().optional(),
  FINANCE_DATABASE_URL: z.string().url().optional(),
  NOTIFICATION_DATABASE_URL: z.string().url().optional(),
  WORKFLOW_DATABASE_URL: z.string().url().optional(),
  BILLING_DATABASE_URL: z.string().url().optional(),
  CAMPAIGN_DATABASE_URL: z.string().url().optional(),
  TICKET_DATABASE_URL: z.string().url().optional(),
  COMM_DATABASE_URL: z.string().url().optional(),
  DOCUMENT_DATABASE_URL: z.string().url().optional(),
  CADENCE_DATABASE_URL: z.string().url().optional(),
  PLANNING_DATABASE_URL: z.string().url().optional(),
  PORTAL_DATABASE_URL: z.string().url().optional(),
  KNOWLEDGE_DATABASE_URL: z.string().url().optional(),
  INCENTIVE_DATABASE_URL: z.string().url().optional(),
  EMAIL_SYNC_DATABASE_URL: z.string().url().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadConfig(): Env {
  return envSchema.parse(process.env);
}

export interface ServiceConfig {
  name: string;
  dbUrl: string;
}

/**
 * Service databases this relay drains.
 *
 * One entry per service that OWNS an `OutboxMessage` table and is actually
 * deployed. `contacts`, `accounts` and `deals` used to be listed here: those
 * services were decommissioned (their CRM models live in crm-service), the
 * databases were left behind empty, and the relay spent every poll interval
 * failing on a database that has no outbox table at all. `leads` is likewise not
 * a separate database - leads are crm-service rows on `nexus_crm`.
 *
 * `analytics` is not here either, and it was: `nexus_analytics` names the
 * ClickHouse database (`CLICKHOUSE_DB` in docker-compose.yml, and
 * analytics-service queries `nexus_analytics.revenue` there), not a Postgres one.
 * Postgres happens to have an empty database of the same name from init.sql, so
 * the relay polled it for an `OutboxMessage` table that nothing ever created and
 * reported 503 forever. analytics-service has no Prisma schema and no database
 * client at all; it consumes events and writes to ClickHouse.
 *
 * Adding a service here is a promise that its database exists and has the outbox
 * table; `config.test.ts` now checks each name against that service's
 * `prisma/schema.prisma` for `model OutboxMessage`, not just for a directory, so a
 * service that exists but has no outbox table cannot linger here again.
 */
const serviceDbKeys: Array<{ name: string; envKey: keyof Env }> = [
  { name: 'auth', envKey: 'AUTH_DATABASE_URL' },
  { name: 'crm', envKey: 'CRM_DATABASE_URL' },
  { name: 'approval', envKey: 'APPROVAL_DATABASE_URL' },
  { name: 'integration', envKey: 'INTEGRATION_DATABASE_URL' },
  { name: 'reporting', envKey: 'REPORTING_DATABASE_URL' },
  { name: 'territory', envKey: 'TERRITORY_DATABASE_URL' },
  { name: 'finance', envKey: 'FINANCE_DATABASE_URL' },
  { name: 'notification', envKey: 'NOTIFICATION_DATABASE_URL' },
  { name: 'workflow', envKey: 'WORKFLOW_DATABASE_URL' },
  { name: 'billing', envKey: 'BILLING_DATABASE_URL' },
  { name: 'campaign', envKey: 'CAMPAIGN_DATABASE_URL' },
  { name: 'ticket', envKey: 'TICKET_DATABASE_URL' },
  { name: 'comm', envKey: 'COMM_DATABASE_URL' },
  { name: 'document', envKey: 'DOCUMENT_DATABASE_URL' },
  { name: 'cadence', envKey: 'CADENCE_DATABASE_URL' },
  { name: 'planning', envKey: 'PLANNING_DATABASE_URL' },
  { name: 'portal', envKey: 'PORTAL_DATABASE_URL' },
  { name: 'knowledge', envKey: 'KNOWLEDGE_DATABASE_URL' },
  { name: 'incentive', envKey: 'INCENTIVE_DATABASE_URL' },
  { name: 'email-sync', envKey: 'EMAIL_SYNC_DATABASE_URL' },
];

export function getServiceConfigs(env: Env): ServiceConfig[] {
  // Only relay for services whose DATABASE_URL is configured. A relay deployment
  // need not have connectivity to every service DB to start; unset services are
  // simply skipped rather than failing startup.
  return serviceDbKeys
    .map(({ name, envKey }) => ({ name, dbUrl: env[envKey] as string | undefined }))
    .filter((s): s is ServiceConfig => typeof s.dbUrl === 'string' && s.dbUrl.length > 0);
}
