# Scale CRM HTTP on a VPS

Keep one CRM instance for a pilot. For three CRM processes on a single VPS, use the opt-in overlay below. This configuration shares one host, router, PostgreSQL and PgBouncer. It does not provide host failover or establish a throughput guarantee.

## Before changing capacity

1. Schedule a maintenance window. First deploy the compatible release as a single instance and verify its image and rollback record. The CRM image must implement `CRM_HTTP_ONLY`. Do not combine a topology change with a migration or downgrade.
2. Use Docker Compose with `!override` support. The deployment configuration was tested with Compose 2.40.3. Confirm `curl`, `jq` and working Docker DNS. Reserve loopback port 3001. The overlay supports the VPS target only.
3. Budget three CRM containers at four CPUs and 1 GiB each, one router at one CPU and 256 MiB, PostgreSQL at four CPUs, web and notification at two CPUs each, plus all other services. These are ceilings. Verify real headroom, database and PgBouncer connection limits, Redis, Kafka lag and disk space under a simultaneous workload.
4. Follow [the audit spool runbook](audit-spool.md) for **each** CRM volume. Preserve the same recovery key. Each HTTP process needs its own persistent, writable audit spool. Confirm a current backup, recovery rehearsal and compatible rollback release before admitting users.

## Activate and verify

Change the protected runtime dotenv outside the checkout (`/etc/nexus/staging.env` for staging, `/etc/nexus/prod.env` for production).

```dotenv
NEXUS_CRM_REPLICAS=3
NEXUS_CRM_CAPACITY=enterprise
NEXUS_CRM_CPUS=4
```

Use the normal staging workflow or production deploy script for the verified revision. Deployment helpers read the replica setting from the selected dotenv. Do not invoke the base Compose files alone. Never log or save resolved Compose JSON, which includes secrets.

- The edge and web continue to use `crm-service:3001`. A private Caddy sidecar shares the primary network namespace. Host access stays on `127.0.0.1:3001`. The primary process listens internally on 3101. The two additional containers expose no host ports. Only the primary starts CRM consumers and scheduled jobs.
- Caddy directs internal routes, health, readiness and metrics to the primary. Other requests use least connections, readiness checks and no automatic request replay. Scrape replica metrics separately over the private network when diagnosing individual workers.
- Run the full deployment health gate. It checks actual CPU limits, router namespace, worker flags, loopback, web connectivity and each upstream's database readiness. Verify all CRM image IDs and zero restarts. Test one authorized read, one write, a denied cross-tenant read, audit delivery and exactly one expected workflow effect. Review each worker's logs for unexpected job starts.
- Rehearse the 500-session sales workload with the event backlog active in isolation. Keep the promotion gate closed until latency, errors, event drain, audit persistence and all-role sales journeys meet the release criteria.

## Roll back safely

1. Stop new traffic and background callers, then wait for in-flight requests. Check all three spools with the [audit recovery procedure](audit-spool.md). Confirm no pending or quarantined records and reconcile persisted audit events. If recovery is incomplete, keep the volumes, key and compatible release available and follow the recovery procedure before scaling down.
2. For a compatible release rollback at the same scale, use the complete verified release. Partial rollback of a shared network namespace is unsafe. The rollback script refuses partial or incompatible scaled releases.
3. To return to one instance, set `NEXUS_CRM_REPLICAS=1` in the same dotenv and redeploy the same verified revision through the deployment workflow. It removes orphaned containers. Keep the named volumes and recovery key. Never prune volumes. Verify the primary is serving port 3001 directly, the router and both workers have stopped, and scheduled work resumes once.
4. Rerun health, image, audit and role checks before reopening traffic. If an older release is required, use its normal rollback procedure only after confirming single-instance operation and schema compatibility.
