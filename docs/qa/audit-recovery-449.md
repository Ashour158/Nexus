# PR 449 • audit recovery rehearsal

## Evidence on 26 December 2026

The test used an isolated Docker network on the existing host, a fresh PostgreSQL database created from the audit migration, Redis, Kafka, ZooKeeper and an audit consumer. No host ports or external delivery. The application image was built from 33140b66. The second consumer run used the one-line subscription change in this PR applied to the compiled consumer in that disposable container.

Each run stopped the broker, submitted 24 synthetic HTTP audit events to AuditTrail in a separate Node process, closed the publisher, restarted the broker, replayed the recovery queue in a fresh process and deliberately published the same 24 IDs again. The test did not write live tenant data or make real HTTP mutations.

| Observation | Kafka | AuditLog |
|---|---|---|
| First subscription using latest and no stored group offset | 48 retained, no committed offset | 0 rows after more than two minutes |
| Restart with earliest for a group with no offset | Offset 48, lag 0 | 24 rows across two tenants |
| Another broker interruption with a prior offset and 24 new IDs | Offset 96, lag 0 | 48 rows, 48 unique event IDs, 48 unique request IDs |

The final query verified tenant, actor and correlation ID against the synthetic sequence. There were zero mismatches and no pending recovery entries. The subscription setting only changes the fallback when a valid committed offset is unavailable. Before rollout, assess the volume of retained records that might need replay.

## Operational prerequisites and limits

- Keep the recovery secret stable and stored separately from backups. New production environments generate AUDIT_RECOVERY_KEY. Existing services fall back to ENCRYPTION_MASTER_KEY when available. A service without a key or a Redis connection has no recovery queue.
- Recovery entries use authenticated encryption and per-service leases. Recover pending entries before changing the key. Do not manually delete an unreadable entry to make a counter green.
- Monitor nexus_audit_events_total for deferred, recovered, replay_error, replay_delayed, failed, timed_out and dropped outcomes. Reconcile actual IDs and receiving tenant records, including on failed relay acknowledgment.
- A broker acknowledgment does not prove database delivery. Verify committed partition offsets, lag and the count of distinct IDs in the destination after every fault.
- The recovery queue is bounded at 5,000 per service. Redis persistence and memory headroom require separate verification. This rehearsal did not test simultaneous cache and broker loss, a source crash before persistence, permanent invalid messages or an independent host failover. An audit record created after the business mutation does not constitute an atomic transaction with that mutation.

The checklist in [enterprise-release-446.md](enterprise-release-446.md) remains open.
