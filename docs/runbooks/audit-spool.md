# Recover the HTTP audit trail

This runbook covers the encrypted per-service spool used by the HTTP mutation hook. An HTTP 200, a running broker or an empty source directory alone cannot establish that the audit ledger is complete. The final check is a persisted row for every expected event in its original tenant.

## Before rollout

- Mount persistent storage at the absolute path in `AUDIT_SPOOL_DIR` for every participating service. Keep the service name, mount identity and key stable during replacement. Each service writes into its own directory. Verify the container UID can create, rename, sync and delete files. Linux requires directory sync as well as file sync. Use a filesystem that supports atomic same-directory rename and exclusive mkdir. Keep host access restricted.
- Supply a high-entropy `AUDIT_RECOVERY_KEY` of at least 32 characters through the deployment secret store. The code falls back to `ENCRYPTION_MASTER_KEY`. Record the key version in the release manifest. Never store key material with a volume backup or in a ticket. Confirm an independent operator can recover the correct version.
- Provision 5,000 slots per service. Each encoded record can occupy 64 KiB. Budget at least 312.5 MiB plus directory, block and journal overhead, and more than 10,000 free inodes per full service queue. Verify aggregate host capacity and headroom for Kafka, PostgreSQL and Redis separately. At 50 sustained mutations per second with no successful sends, an empty queue can fill in about 100 seconds.
- The hook waits for local persistence before replying when that path succeeds. A disk write failure triggers a counted fallback to the in-memory queue and optional Redis recovery. Those events can be lost during simultaneous outages. A process crash after the business commit and before the HTTP hook also needs source-level transactional outbox protection. This volume does not protect against host loss. Include the volumes in encrypted off-host backups and test them on a separate host.

## Triage and containment

1. Page the incident owner on `NexusAuditSpoolError` or `NexusAuditEventsLost`. Mark the incident window in UTC, affected source instances, release SHA and key version. Restrict traffic to affected mutation paths if the spool cannot persist or is approaching capacity. Keep reads and recovery workers available.
2. Investigate `NexusAuditReplayDelayed` and `NexusAuditSpoolGrowing` before capacity runs out. The growth rule compares writes with acknowledged sends over five minutes. It cannot count historical slots, unobserved scrapes or other replicas. A first failure before a scrape may not show up in a rate. Compare alert outcomes with service logs and inspect the actual volume.
3. Use the following read-only commands from the checkout. Replace the example container with the affected source. Do not dump environment variables, Redis values, ciphertext or customer details.

```sh
source_container=nexus-crm
docker inspect -f '{{range .Mounts}}{{println .Destination .Name .RW}}{{end}}' "$source_container"
docker exec "$source_container" sh -c 'id && df -h "$AUDIT_SPOOL_DIR" && df -i "$AUDIT_SPOOL_DIR"'
docker exec -i "$source_container" node --input-type=module < scripts/qa/audit-spool-status.mjs
```

4. Repeat the snapshot. Active writes, renames and acknowledgements can change counts during a scan. A persistent `incomplete` or `unexpected` slot requires evidence preservation and review. Do not rename a partial write into a ready record. Do not delete leased records, flush Redis, reset consumer offsets or remove volumes.

## Restore, restart and reconcile

1. Restore volume access, space and the original key before resuming traffic. Verify broker partitions, replication, consumer availability and audit database connectivity. Check Redis separately for older deferred records under `audit:retry:v1:<service>`. Use only the sorted set cardinality through the approved Redis administration channel.
2. Restart one affected source at a time using the same release, volume and secret version. Verify the mount again before restoring writes. The source polls every five seconds and considers at most 100 claims per replay pass. An abandoned lease can take the publish timeout plus 15 seconds to expire. Retries preserve event identity. An acknowledged send removes the slot. A lost acknowledgement may cause duplicate broker delivery.
3. Track `spooled`, `spool_published`, `deferred`, `recovered`, `replay_delayed`, `spool_write_error`, `spool_replay_error`, `failed`, `timed_out` and `dropped` on `nexus_audit_events_total`. Counter differences are diagnostic only. Compare broker lag to the pre-incident baseline and verify repeated snapshots show no stranded or incomplete slots. A restart resets process counters.
4. Within each authorized tenant, reconcile the original operation IDs and correlation IDs from the incident journal to the audit ledger, the source mutation history and broker evidence. The consumer deduplicates by event ID. Distinct actions can share a correlation ID. Require exactly one stored row per expected event, correct action, tenant, actor and status. Track missing rows, duplicate effects, unresolved identities and timestamps separately. Do not manufacture replacement history or replay business mutations to fill audit gaps.
5. Record time to restore safe writes and time to complete reconciliation separately. Keep the incident open for any unexplained loss. Require independent ledger review before clearing the rollout gate.

## Key rotation

Pause new mutations, allow in-flight requests to finish and drain both Redis and disk under the old key. Confirm consumer catch-up and reconcile. Snapshot the volume and retain the old secret version separately for the backup retention period. Replace the key consistently across replicas, restart one canary and verify a synthetic mutation reaches the ledger. Then roll the rest. Neither store supports simultaneous key versions. If a wrong key was deployed, pause mutations and preserve a snapshot before changing anything. Recover each generation on an isolated copy with the corresponding key. Never discard unreadable entries to silence the alert.

## Repeatable image drill

```sh
bash scripts/qa/audit-spool-drill.sh "$(docker inspect -f '{{.Image}}' nexus-crm)"
```

The drill uses the local immutable image, two unprivileged containers on an isolated loopback network, an ephemeral key and a unique disposable volume. It uses the compiled Fastify service hook and a local recording publisher. One delivery is accepted without an acknowledgement. A second mutation queues behind it. The source exits without a shutdown flush and a replacement reconciles both records. The script cleans up only its labeled resources. A passing drill covers the source restart path. Real Kafka, Redis, database commits, operator key recovery and host failover still require separate tests.
