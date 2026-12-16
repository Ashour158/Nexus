#!/usr/bin/env node
/**
 * Database URL role gate: every service's database URL must name the role that service
 * runs as, read from the MERGED compose config rather than from the base file.
 *
 * Why this exists: docker-compose.prod.yml overrode eight of outbox-relay's twenty
 * database URLs to ${POSTGRES_APP_USER:-nexus_app}. The base file and the pgbouncer
 * entrypoint both say nexus_relay, and the override predates the relay role, so it was
 * never a decision - it was a copy-paste that outlived its source. The consequence was
 * not an error: reading OutboxMessage as nexus_app with no tenant bound matches nothing
 * under RLS, so the relay published zero rows for every tenant and logged nothing.
 *
 * Why the MERGED config: a check that reads docker-compose.yml cannot see an override in
 * docker-compose.prod.yml, and an override is exactly where this defect lived. The
 * production stack runs `-f docker-compose.yml -f docker-compose.prod.yml`, so that is
 * what this reads.
 *
 * Rules, binary:
 *   - every environment key ending in _DATABASE_URL must parse, and its user must equal
 *     the role that service runs as;
 *   - the role is nexus_app by default, nexus_relay for outbox-relay, and per-variable
 *     for the sweeper URLs declared in VAR_ROLES;
 *   - a service listed in SWEEPING_SERVICES must HAVE a SWEEPER_DATABASE_URL. A check
 *     over present URLs cannot report an absent one, and an absent sweeper URL is the
 *     failure this rule exists for: the sweeps it starts fail open and log, so the
 *     stack runs with every cross-tenant sweep switched off and nothing in the
 *     configuration says so;
 *   - an owner or unknown role is a violation wherever it appears.
 *
 * What it does not prove: that the role's grants and RLS policies are right, or that the
 * stack can reach the database. It proves the credential each service is handed.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const APP_ROLE = 'nexus_app';

/** The role a service runs as, when it is not the application role. */
const SERVICE_ROLE = {
  'outbox-relay': 'nexus_relay',
};

/**
 * Services whose workers sweep across tenants, and what each one sweeps. Every
 * service listed here must be handed a SWEEPER_DATABASE_URL: without it the sweep
 * fails at startup, they catch that failure and only log it, so a missing
 * URL is a log line and nothing stops the container. The list is explicit
 * because the checker cannot tell from a compose file which code paths a
 * service boots.
 *
 * The list shrinks as the isolation campaign converts each sweep to a tenant
 * walk on the scoped client, and it may only shrink: a service that stops
 * building a cross-tenant client stops needing the credential, and leaving it
 * listed would require a role grant for a sweep it no longer runs. When the
 * list is empty the nexus_sweeper role has no callers and can leave the deploy.
 * Each removal is recorded with its reason and the date, because the count is
 * a deploy requirement and a reader needs to know which change lowered it.
 */
export const SWEEPING_SERVICES = {
  // Empty, and it should stay that way. Every sweep converted on 2026-12-16: comm in
  // #368, approval in #365, billing in #369, cadence in #370, blueprint in #374. Each
  // asks nexus_active_tenants() which tenants have work and binds the tenant it names,
  // so none of them builds a cross-tenant client and none needs a sweeper credential.
  //
  // The deploy no longer hands any service a SWEEPER_DATABASE_URL (2026-12-16, the
  // last step of this workstream), so the sweeper half of this check has no subject
  // left: SWEEPING_SERVICES stays empty, VAR_ROLE no longer names nexus_sweeper, and
  // the sweeper fixtures are gone. The check itself stays, because it was always two
  // checks in one costume: ticket-service must still carry
  // TICKET_SLA_SWEEP_DATABASE_URL naming nexus_sla_sweep, and that role has a live
  // caller. The role, its password and the deploy gates that prove it stay in the
  // deploy; only the services' credential left.
};

const SWEEPER_ROLE = 'nexus_sweeper';
const SWEEPER_VARIABLE = 'SWEEPER_DATABASE_URL';

/** Variables inside a service that legitimately name a different role. */
const VAR_ROLE = {
  // The only second role a service is still handed on 2026-12-16, and it is not the
  // sweeper: ticket-service's SLA breach sweep reads across tenants through
  // nexus_sla_sweep, a role with a caller and a pgbouncer entry of its own. The four
  // SWEEPER_DATABASE_URL entries came out when that URL left the deploy, which was the
  // last step of the sweep conversion.
  'ticket-service': { TICKET_SLA_SWEEP_DATABASE_URL: 'nexus_sla_sweep' },
};

/**
 * Infrastructure that legitimately names an owner role: pgbouncer's own upstream URL is
 * how it reaches postgres for auth_query, and it is not an application service - it holds
 * no tenant rows of its own. Narrow on purpose: one service, one variable, so this cannot
 * become a general exemption.
 */
const INFRA_EXEMPT = {
  pgbouncer: { DATABASE_URL: 'upstream to postgres for auth_query; not an application service' },
};

/** Roles that own databases. An application service must never be handed one. */
const OWNER_ROLES = new Set(['postgres', 'nexus', 'root', 'admin']);

export function expectedRole(service, variable) {
  return VAR_ROLE[service]?.[variable] ?? SERVICE_ROLE[service] ?? APP_ROLE;
}

/** Pull the user out of a postgres URL, or null when it cannot be parsed. */
export function urlUser(value) {
  try {
    const url = new URL(value);
    if (!/^postgres(ql)?:$/.test(url.protocol)) return null;
    return decodeURIComponent(url.username) || null;
  } catch {
    return null;
  }
}

/**
 * Every violation in a merged compose config object ({services: {name: {environment}}}).
 * Pure, so the test can hand it a fixture rather than a live docker.
 */
export function findRoleViolations(config) {
  const violations = [];
  const services = config?.services ?? {};
  const exemptions = [];
  let urls = 0;

  for (const [service, definition] of Object.entries(services)) {
    const raw = definition?.environment ?? {};
    const entries = Array.isArray(raw)
      ? raw.map((entry) => {
          const at = String(entry).indexOf('=');
          return at === -1 ? [String(entry), ''] : [String(entry).slice(0, at), String(entry).slice(at + 1)];
        })
      : Object.entries(raw);

    for (const [variable, value] of entries) {
      if (!/(^|_)DATABASE_URL$/.test(variable)) continue;
      if (INFRA_EXEMPT[service]?.[variable]) {
        exemptions.push({ service, variable });
        continue;
      }
      urls += 1;
      const expected = expectedRole(service, variable);
      const user = urlUser(String(value ?? ''));

      if (user === null) {
        violations.push({ service, variable, found: '<unparseable>', expected, why: 'the value is not a postgres URL with a user' });
        continue;
      }
      if (OWNER_ROLES.has(user)) {
        violations.push({ service, variable, found: user, expected, why: 'the value names a database owner role' });
        continue;
      }
      if (user !== expected) {
        violations.push({ service, variable, found: user, expected, why: `this service runs as ${expected}` });
      }
    }
  }

  // Presence, not just role: a sweeping service with no sweeper URL is a service
  // whose cross-tenant work cannot start, and it fails open.
  for (const [service, what] of Object.entries(SWEEPING_SERVICES)) {
    const definition = services[service];
    if (!definition) continue; // a service absent from this config is not this check's business
    const raw = definition.environment ?? {};
    const variables = Array.isArray(raw)
      ? raw.map((entry) => String(entry).split('=')[0])
      : Object.keys(raw);
    if (variables.includes(SWEEPER_VARIABLE)) continue;
    violations.push({
      service,
      variable: SWEEPER_VARIABLE,
      found: '<missing>',
      expected: SWEEPER_ROLE,
      why: `${what} reads across tenants and cannot start without it; a sweeping service with no sweeper URL runs with that sweep switched off`,
    });
  }

  return { violations, urls, exemptions, services: Object.keys(services).length };
}

function mergedConfigFromCompose() {
  const output = execFileSync(
    'docker',
    ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return JSON.parse(output);
}

function main(argv) {
  const fromJsonAt = argv.indexOf('--from-json');
  let config;
  try {
    config = fromJsonAt === -1
      ? mergedConfigFromCompose()
      : JSON.parse(readFileSync(argv[fromJsonAt + 1], 'utf8'));
  } catch (err) {
    const detail = err?.stderr?.toString?.().trim() || err?.message || String(err);
    console.error(`FAIL  could not read the merged compose configuration: ${detail}`);
    console.error('FAIL  this is not a verdict about the URLs: the configuration was never read');
    process.exit(2);
  }

  const { violations, urls, exemptions, services } = findRoleViolations(config);
  if (urls === 0) {
    console.error('FAIL  the merged configuration declares no *_DATABASE_URL at all, so this check verified nothing');
    process.exit(2);
  }
  if (violations.length > 0) {
    const missing = violations.filter((v) => v.found === '<missing>');
    const wrongRole = violations.filter((v) => v.found !== '<missing>');
    for (const v of missing) {
      console.error(`FAIL  ${v.service} ${v.variable} is missing (${v.why})`);
    }
    for (const v of wrongRole) {
      console.error(`FAIL  ${v.service} ${v.variable} names '${v.found}' but should name '${v.expected}' (${v.why})`);
    }
    if (wrongRole.length > 0) {
      console.error(`FAIL  ${wrongRole.length} of ${urls} database URL(s) hand a service a role it does not run as`);
    }
    if (missing.length > 0) {
      console.error(`FAIL  ${missing.length} service(s) sweep across tenants and are not handed a ${SWEEPER_VARIABLE}`);
    }
    process.exit(1);
  }
  const exempt = exemptions.length > 0 ? ` (${exemptions.map((e) => `${e.service}.${e.variable}`).join(', ')} exempt: infrastructure, not a service credential)` : '';
  console.log(`OK - ${urls} database URL(s) across ${services} service(s), each naming the role its service runs as${exempt}`);
}

if (process.argv[1] && process.argv[1].endsWith('check-db-url-roles.mjs')) main(process.argv.slice(2));
