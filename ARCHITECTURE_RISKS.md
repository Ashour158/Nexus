# Nexus Architecture Risks

## Current Topology

Production is a resource-fragile single Linux VPS plus a managed
Postgres. One host is not high availability. Caddy, web, gateway, Kafka, Redis,
ClickHouse, Meilisearch, MinIO, identity, and observability remain shared-fate
on the host. Managed Postgres can survive host loss, but applications
still stop when the host stops.

Restore from backup is recovery, not failover. RPO and RTO are not measured in
this environment. Measure them with:

```sh
ENV_FILE=/etc/nexus/prod.env BACKUP_AGE_IDENTITY_FILE=/root/.config/age/nexus-backup-age-identity.txt sh scripts/nexus-restore-drill.sh /path/to/nexus-backup-YYYYmmddTHHMMSSZ.tar.age
```

## Residual Risks

- Single host loss stops all application traffic until a new host is
  provisioned and restored.
- Kafka, Redis, ClickHouse, Meilisearch, MinIO, Keycloak, Prometheus, Grafana,
  Alertmanager, and Caddy have shared host, disk, and kernel fate.
- Local Docker volumes are not durable across host loss unless captured by the
  encrypted backup workflow and verified by restore drill.
- Periodic off-host observability export is delayed evidence, not live remote
  telemetry.
- Capacity pressure can still cause cascading failures before alerts are acted
  on.
- Managed Postgres protects database storage better than the host, but DDL,
  restore, and credentials still require disciplined operator access.

## Phased Target

Phase 1 keeps the host model but hardens operations: encrypted off-host
backups, restore drills, capacity alerts, off-host evidence export, and exact DR
runbooks. Cost category: current host, managed Postgres, object storage or
rclone target, and alert webhook.

Phase 2 splits shared-fate services: managed Redis, managed object storage,
managed search or a dedicated Meilisearch node, managed ClickHouse or separate
analytics VM, and managed log/metric endpoints. Cost category: several small
managed services plus storage and egress.

Cost anchors are deliberately not recorded here. The deployment target is not
fixed yet, and a price copied from one provider's page becomes a wrong number the
day the target changes. Re-derive them from the chosen provider at purchase time:

- one app node sized for 8 GiB RAM and 4 vCPU (the compose stack runs Postgres,
  Kafka, OpenSearch, ClickHouse and 30+ services on one box today);
- a second app node for the Phase 3 split;
- object storage for backups, with egress priced separately;
- managed Postgres, Redis and search once Phase 2 splits shared fate.

Until that is measured, treat every monthly figure as unknown rather than
inherited from an older host.

Phase 3 moves the application tier to multiple hosts or a managed orchestrator
behind a load balancer, with remote-write metrics and centralized logs. Cost
category: load balancer, two or more app nodes, managed data services, backup
storage, log ingestion, metric retention, and on-call alerting.

## Decision Triggers

- Any customer-facing uptime commitment above single-host best effort.
- Backup artifact age or restore drill duration exceeds business tolerance.
- Disk or inode warning fires more than twice in a week.
- Kafka, Redis, ClickHouse, Meilisearch, or MinIO recovery dominates drill time.
- The host regularly exceeds 70 percent CPU or memory during normal traffic.
- Compliance requires independently retained logs or immutable backup evidence.
