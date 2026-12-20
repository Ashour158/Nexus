import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getServiceConfigs, type Env } from '../config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICES_DIR = resolve(HERE, '../../../');

const url = (db: string) => `postgresql://nexus:nexus@localhost:6432/${db}`;

/** Build an Env with only the keys a case cares about. */
function env(overrides: Record<string, string | undefined> = {}): Env {
  return { PORT: '3027', JWT_SECRET: 'x'.repeat(32), ...overrides } as unknown as Env;
}

describe('getServiceConfigs', () => {
  it('relays a configured service', () => {
    const configs = getServiceConfigs(env({ CRM_DATABASE_URL: url('nexus_crm') }));
    expect(configs).toEqual([{ name: 'crm', dbUrl: url('nexus_crm') }]);
  });

  it('skips a service whose database url is not set', () => {
    expect(getServiceConfigs(env())).toEqual([]);
  });

  it('ignores the decommissioned services even when a stale url is configured', () => {
    // docker-compose.yml still carries these variables from before contacts-service
    // and accounts-service were removed. A configured url must NOT be enough to
    // make the relay poll a database that no service owns.
    const configs = getServiceConfigs(
      env({
        CONTACTS_DATABASE_URL: url('nexus_contacts'),
        ACCOUNTS_DATABASE_URL: url('nexus_accounts'),
        DEALS_DATABASE_URL: url('nexus_deals'),
        LEADS_DATABASE_URL: url('nexus_leads'),
        CRM_DATABASE_URL: url('nexus_crm'),
      })
    );
    expect(configs.map((c) => c.name)).toEqual(['crm']);
  });

  it('only names services that exist in this repository', () => {
    const everything = env({
      AUTH_DATABASE_URL: url('nexus_auth'),
      CRM_DATABASE_URL: url('nexus_crm'),
      APPROVAL_DATABASE_URL: url('nexus_approval'),
      INTEGRATION_DATABASE_URL: url('nexus_integration'),
      REPORTING_DATABASE_URL: url('nexus_reporting'),
      TERRITORY_DATABASE_URL: url('nexus_territory'),
      FINANCE_DATABASE_URL: url('nexus_finance'),
      NOTIFICATION_DATABASE_URL: url('nexus_notification'),
      WORKFLOW_DATABASE_URL: url('nexus_workflow'),
      BILLING_DATABASE_URL: url('nexus_billing'),
      CAMPAIGN_DATABASE_URL: url('nexus_campaign'),
      TICKET_DATABASE_URL: url('nexus_ticket'),
      COMM_DATABASE_URL: url('nexus_comm'),
      DOCUMENT_DATABASE_URL: url('nexus_document'),
      CADENCE_DATABASE_URL: url('nexus_cadence'),
      PLANNING_DATABASE_URL: url('nexus_planning'),
      PORTAL_DATABASE_URL: url('nexus_portal'),
      KNOWLEDGE_DATABASE_URL: url('nexus_knowledge'),
      INCENTIVE_DATABASE_URL: url('nexus_incentive'),
      EMAIL_SYNC_DATABASE_URL: url('nexus_email_sync'),
    });

    const configs = getServiceConfigs(everything);
    expect(configs.length).toBe(20);

    const phantom = configs
      .map((c) => c.name)
      .filter((name) => !existsSync(resolve(SERVICES_DIR, `${name}-service`)));
    expect(phantom).toEqual([]);

    // A directory is not a table. `analytics` passed the check above for months
    // while pointing at a ClickHouse database name that Postgres also happened to
    // have, empty: the relay polled a database with no outbox table and reported
    // 503 forever. The promise in config.ts is that the service has the outbox
    // table, so the check is on the model.
    const noOutboxModel = configs
      .map((c) => c.name)
      .filter((name) => {
        const schema = resolve(SERVICES_DIR, `${name}-service`, 'prisma/schema.prisma');
        return !existsSync(schema) || !/^model OutboxMessage\b/m.test(readFileSync(schema, 'utf8'));
      });
    expect(noOutboxModel).toEqual([]);
  });
});
