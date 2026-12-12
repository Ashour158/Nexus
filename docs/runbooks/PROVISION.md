# Provision a host and deploy Nexus

One page. Install these things, set these values, run one command. If the target
changes, you change one file, not this page's instructions.

---

## 1. Pick the target (one place)

| Kind | What it means | Selected by |
|---|---|---|
| `vps` (default) | One Linux host runs everything: Postgres, Redis, Kafka, Meilisearch, MinIO, ClickHouse, Keycloak, Kong, Prometheus, Alertmanager, the services, Caddy as the edge. | nothing to do |
| `managed` | Data services live on a platform; the host runs app containers only. | `NEXUS_TARGET_KIND=managed` plus `deploy/target-managed.yml` (copy the `.example`) |

The decision lives in [scripts/prod/target.sh](../../scripts/prod/target.sh) and
nowhere else. Every other script asks it what the stack looks like. Choosing
`managed` without the override file fails immediately with instructions instead
of half-starting a local Postgres.

If the target is a managed platform, the platform-specific parts (which local
services to switch off, which endpoints to point at) go in
`deploy/target-managed.yml`. Nothing else changes.

---

## 2. Install (one command, read-only first)

```sh
git clone <repo-url> /srv/nexus        # any path; call it $NEXUS_DIR
cd /srv/nexus
sudo scripts/prod/provision.sh         # reports what is missing, changes nothing
sudo scripts/prod/provision.sh --apply # installs it
```

`provision.sh` installs and checks:

- Docker Engine and the Compose v2 plugin (2.20 or newer)
- `curl`, `git`, `jq`, `openssl`, `gettext-base`, `flock`
- `vm.max_map_count=262144`, which Kafka and OpenSearch need
- `/etc/nexus` (0700) for the runtime dotenv, `/var/log/nexus`, `/var/backups/nexus`
- enough RAM and disk for the full stack, and a synchronised clock

It refuses to guess on an unsupported distro: it prints the packages to install
by hand instead of half-configuring the host.

Manual equivalent, if you would rather not run it:

```sh
# Debian/Ubuntu
apt-get update && apt-get install -y ca-certificates curl git jq openssl gettext-base
curl -fsSL https://get.docker.com | sh
apt-get install -y docker-compose-plugin
sysctl -w vm.max_map_count=262144 && echo 'vm.max_map_count=262144' > /etc/sysctl.d/99-nexus.conf
install -d -m 0700 /etc/nexus && install -d /var/log/nexus /var/backups/nexus
```

---

## 3. Set the values (one command)

```sh
cd /srv/nexus
sudo scripts/prod/secrets-init.sh --domain crm.example.com
```

That writes `/etc/nexus/prod.env`, mode 0600, outside the repository, with fresh
random values for the database, Redis, MinIO, JWT, internal-service and
encryption secrets. It prints the path and the key names, never a value. Add
`--public-ip` if you want it recorded.

What you must supply yourself:

| Value | Where | Why |
|---|---|---|
| public hostname | `--domain` | the edge certificate and the health check |
| DNS A record for that hostname | your DNS provider | Caddy cannot get a certificate without it |
| `NEXUS_RLS_POSTURE` | edit `/etc/nexus/prod.env` | left empty on purpose: it decides whether the database enforces tenant isolation. The launch posture is `policies` (every table with a `tenantId` column gets a tenant policy); `enforced` also binds the table owner. `role-only` and `off` install no policies, and `scripts/prod/preflight.sh` fails while the value is empty |
| `ALERT_WEBHOOK_URL` | edit `/etc/nexus/prod.env` | otherwise alerts are generated and delivered nowhere |
| `BACKUP_AGE_RECIPIENT`, `BACKUP_RCLONE_DEST`, `BACKUP_PG*` | same file | the nightly encrypted backup refuses to run without an off-host target |

The same file carries one `<SERVICE>_DATABASE_URL` for every service in the stack
that has migrations, all pointing at `postgres:5432` and naming the application
role. That is deliberate: `scripts/prod/migrate.sh` rewrites the credential to the
owning role inside the one-off migration container, so DDL never runs as the
application role and never goes through pgbouncer.

Optionally, to keep a recovery copy in git (recommended, needs an age key):

```sh
cp /etc/nexus/prod.env ./secrets/prod.env
scripts/sops-encrypt.sh secrets/prod.env secrets/prod.env.sops.env
rm -f ./secrets/prod.env
```

See [SECRETS.md](../SECRETS.md) for the key handling.

---

## 4. Deploy (one command)

```sh
cd /srv/nexus
sudo scripts/prod/deploy.sh --dry-run   # every check, no changes
sudo scripts/prod/deploy.sh             # snapshot, migrate, pull, start, verify, record
```

The dry run is the rehearsal. It checks docker, disk, git hygiene, the runtime
dotenv, the compose render, image availability, database existence, the recorded
rollback target, backup age and the edge ports, and it changes nothing. If it
passes, the real run has nothing new to discover.

The real run takes a verified Postgres snapshot, applies migrations inside the
service images, pulls the release, waits for every container healthcheck, proves
the public edge answers 200, records the release as known-good, and rolls back by
itself if the start or the health gate fails.

The database steps run in this order, and the order is the point:

1. **migrations**, as the owning role (`POSTGRES_USER`) — tables are owned by
   the owner, never by the application;
2. **row-level security and the application role** (`scripts/db/apply-rls.sh`) —
   installs the tenant policies, creates the non-owner `nexus_app` role with
   `NOBYPASSRLS`, sets its password from the same secret the services use, and
   verifies the catalog;
3. **app start**.

Services connect as `nexus_app`. Postgres lets a superuser, and by default a
table owner, bypass row-level security, so an app connecting as the owner would
make tenant isolation decorative. A missing `scripts/db/apply-rls.sh` stops the
deploy; `NEXUS_ALLOW_MISSING_RLS=1` is for throwaway hosts only. Policies are
installed but not FORCE'd unless you pass `NEXUS_RLS_ENFORCE=1`, which is only
correct once every tenant route sets `app.current_tenant_id` in its own
transaction.

---

## 5. After the first deploy (once, on the same host)

```sh
sudo sh scripts/install-backup-timer.sh          # nightly encrypted backup, 03:15 UTC
sudo sh scripts/install-backup-verify-timer.sh   # weekly restore drill
sudo sh scripts/install-health-monitor.sh        # 5-min health, hourly backup freshness
sudo scripts/prod/backup-verify.sh               # prove a restore works, now
```

Until `backup-verify.sh` has produced a report, there is no evidence that a
backup can be restored, only that one was written.

---

## 6. What is deliberately not here

- No host address, IP or provider name. The host is whatever you provisioned;
  its address belongs in your DNS and your private notes, not in this repository.
- No credentials in the tree. Everything secret is generated into `/etc/nexus/`
  or decrypted there from a SOPS bundle.
- No assumption about a previous host layout. The clone path is `$NEXUS_DIR`,
  the compose file set comes from `scripts/prod/target.sh`, and the systemd units
  are rendered with the real path at install time.

## 7. Sequenced follow-up, not a go-live step

Image size: finance-service currently ships Chromium for invoice and quote PDFs
(`services/finance-service/src/lib/pdf-generator.ts` launches puppeteer-core with
`CHROMIUM_PATH`). The in-process renderer that removes that need lives on the CPQ
branch, unmerged. Do this as **one** follow-up commit, the moment that branch
merges, so the image and the code never disagree even for one deploy:

1. CPQ slice merges (the in-process renderer is in `finance-service`).
2. In the same commit: drop `chromium nss freetype harfbuzz ttf-freefont` from
   `services/finance-service/Dockerfile`, and add `font-noto-arabic` to
   `services/document-service/Dockerfile` (which keeps the stack's only Chromium,
   for report exports and right-to-left documents).
3. Verify: a quote and an invoice PDF still render, and a right-to-left document
   still renders.

Doing step 2 before step 1 breaks invoicing on the first PDF request: 236 MiB of
image is not worth that. `document-service` is the only image that keeps a
browser; no other image in the 37 carries one it does not use.

For the full operating reference (health, alerting, backups, rollback, limits)
see [PRODUCTION_DEPLOY.md](./PRODUCTION_DEPLOY.md). For total host loss see
[DISASTER_RECOVERY.md](./DISASTER_RECOVERY.md).
