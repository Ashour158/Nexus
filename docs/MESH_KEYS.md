# Internal mesh signing keys (D2)

Each service that issues a mesh capability token signs with its own RSA-2048 key.
The keys are generated on the host that uses them, by `scripts/prod/secrets-init.sh`
(fresh host) or `scripts/prod/secrets-init.sh --mesh-keys-only` (existing host, adds
keys and touches nothing else). No key value is printed, committed or sent.

## What D1 verifies, which fixes the key shape

- Algorithm RS256 only (`mesh-capability.ts`).
- Public keys come from the JWKS at `MESH_JWKS_URL`, looked up by the token's `kid`.
- This change adds one rule: the `kid` must be the token's `iss`, or `<iss>:<suffix>`
  during a rotation. Before it, any key in the keyset verified a token claiming any
  issuer, so separate keys bought nothing.

## Layout on the host (default `/etc/nexus/mesh`)

- `keys/<service>.pem`: private key, mode 0600, owned by the uid the service's
  container runs as (read from its Dockerfile). The directory is 0700.
- `jwks.json`: public keys only, mode 0644.

Private keys are files mounted read-only into the one container that signs with
them, never environment variables (docker inspect, the process table and crash dumps
show those).

## Placement

Derived from the issuer set, `docker-compose.yml` and each Dockerfile by
`scripts/prod/mesh-placement.sh`. Re-run it rather than trusting this copy.

| issuer (kid) | compose service | private key on the host | mounted read-only at | container user |
|---|---|---|---|---|
| analytics-service | analytics-service | /etc/nexus/mesh/keys/analytics-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| approval-service | approval-service | /etc/nexus/mesh/keys/approval-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| audit-consumer | audit-consumer | /etc/nexus/mesh/keys/audit-consumer.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| auth-service | auth-service | /etc/nexus/mesh/keys/auth-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| billing-service | billing-service | /etc/nexus/mesh/keys/billing-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| cadence-service | cadence-service | /etc/nexus/mesh/keys/cadence-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| comm-service | comm-service | /etc/nexus/mesh/keys/comm-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| crm-service | crm-service | /etc/nexus/mesh/keys/crm-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| data-service | data-service | /etc/nexus/mesh/keys/data-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| deals-service | NONE: no service in docker-compose.yml | /etc/nexus/mesh/keys/deals-service.pem | nowhere to mount | service (uid 1001) |
| document-service | document-service | /etc/nexus/mesh/keys/document-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| email-sync-service | email-sync-service | /etc/nexus/mesh/keys/email-sync-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| finance-service | finance-service | /etc/nexus/mesh/keys/finance-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| incentive-service | incentive-service | /etc/nexus/mesh/keys/incentive-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| integration-service | integration-service | /etc/nexus/mesh/keys/integration-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| knowledge-service | knowledge-service | /etc/nexus/mesh/keys/knowledge-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| metadata-service | metadata-service | /etc/nexus/mesh/keys/metadata-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| planning-service | planning-service | /etc/nexus/mesh/keys/planning-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| portal-service | portal-service | /etc/nexus/mesh/keys/portal-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| reporting-service | reporting-service | /etc/nexus/mesh/keys/reporting-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| router-coprocessor | router-coprocessor | /etc/nexus/mesh/keys/router-coprocessor.pem | /run/secrets/mesh-signing-key.pem | 1000:1000 |
| search-service | search-service | /etc/nexus/mesh/keys/search-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| storage-service | storage-service | /etc/nexus/mesh/keys/storage-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| territory-service | territory-service | /etc/nexus/mesh/keys/territory-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| ticket-service | ticket-service | /etc/nexus/mesh/keys/ticket-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |
| workflow-service | workflow-service | /etc/nexus/mesh/keys/workflow-service.pem | /run/secrets/mesh-signing-key.pem | service (uid 1001) |

26 issuers, 1 with no compose service.

## Not settled by D1, so not wired here (D2 decisions)

1. The mount. No compose file mounts a key yet, because no minter reads one. The
   proposed contract is `MESH_SIGNING_KEY_FILE=/run/secrets/mesh-signing-key.pem`
   plus `MESH_SIGNING_KID=<service>` in each issuing service. The minter does not
   exist, so this is a proposal.
2. Serving the keyset. `MESH_JWKS_URL` must be an http(s) URL (the loader uses
   fetch), and nothing serves `jwks.json` yet. A static file behind the existing
   internal network is enough; it holds public keys only.
3. The issuer set. 26 is an upper bound: services whose non-test source carries
   `x-service-token` today. deals-service is in it and has no compose service, so
   its key has nowhere to go. The authoritative set is what callees observe in
   `nexus_mesh_internal_auth_total{branch="capability"}`.
4. The `--from-sops` path of secrets-init.sh restores a dotenv only. Run
   `--mesh-keys-only` afterwards, or keep `mesh/` in the sops recovery copy.
