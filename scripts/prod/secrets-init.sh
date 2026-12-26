#!/usr/bin/env bash
# Create the production runtime dotenv outside the repository.
#
# This is the fast path to a deployable host when there is no SOPS bundle yet:
# it generates strong random values with openssl, asks only for the facts a
# machine cannot invent (the public hostname), and writes the file with mode
# 0600 outside the repository. Nothing secret is ever printed.
#
#   sudo scripts/prod/secrets-init.sh --domain crm.example.com
#   sudo scripts/prod/secrets-init.sh --domain crm.example.com --public-ip $NEXUS_HOST
#   sudo scripts/prod/secrets-init.sh --from-sops secrets/prod.env.sops.env
#   sudo scripts/prod/secrets-init.sh --mesh-keys-only     # existing host: add the mesh signing keys, touch nothing else
#
# After it runs, encrypt a copy into the repository so a replacement host can be
# rebuilt (optional but recommended):
#   scripts/sops-encrypt.sh secrets/prod.env secrets/prod.env.sops.env
#
# The same run also generates the internal-mesh signing keys (one RSA keypair per
# issuing service) as files next to the dotenv, via scripts/prod/mesh-keys.sh:
# private keys never travel, they are made on the host that uses them.
#
# Exit codes: 0 written, 1 refused or failed.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

TARGET="${NEXUS_ENV_FILE:-/etc/nexus/prod.env}"
DOMAIN=""
PUBLIC_IP=""
FROM_SOPS=""
FORCE=0
MESH_ONLY=0
MESH_DIR=""

usage() { sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --public-ip) PUBLIC_IP="${2:-}"; shift 2 ;;
    --from-sops) FROM_SOPS="${2:-}"; shift 2 ;;
    --target) TARGET="${2:-}"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --mesh-keys-only) MESH_ONLY=1; shift ;;
    --mesh-dir) MESH_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

nexus_cd_repo
REPO_ROOT="$(pwd)"

[ -n "$MESH_DIR" ] || MESH_DIR="$(dirname "$TARGET")/mesh"
if [ "$MESH_ONLY" -eq 1 ]; then
  # Additive: an existing host keeps its dotenv and every key it already has.
  exec "$HERE/mesh-keys.sh" --out "$MESH_DIR"
fi

case "$TARGET" in
  /*) ;;
  *) die "--target must be an absolute path outside the repository" ;;
esac
case "$TARGET" in
  "$REPO_ROOT"/*) die "refusing to write secrets inside the repository ($TARGET)" ;;
esac
if [ -e "$TARGET" ] && [ "$FORCE" -ne 1 ]; then
  die "$TARGET already exists. Refusing to overwrite live secrets (pass --force if you really mean it)."
fi
if [ "$(id -u)" -ne 0 ]; then
  warn "not running as root; the file will be owned by $(id -un). The deploy must then run as that user."
fi

# ─── from an encrypted bundle ───────────────────────────────────────────────
if [ -n "$FROM_SOPS" ]; then
  [ -f "$FROM_SOPS" ] || die "encrypted bundle not found: $FROM_SOPS"
  command -v sops >/dev/null 2>&1 || die "sops is required to decrypt $FROM_SOPS"
  if [ "$(id -u)" -eq 0 ]; then
    sh "$REPO_ROOT/scripts/sops-decrypt.sh" "$FROM_SOPS" "$TARGET"
  else
    warn "sops-decrypt.sh requires root; decrypting without the ownership guard"
    tmp="$(mktemp)"
    trap 'rm -f "$tmp"' EXIT
    sops --decrypt --input-type dotenv --output-type dotenv "$FROM_SOPS" > "$tmp"
    install -m 600 "$tmp" "$TARGET"
    rm -f "$tmp"
    trap - EXIT
  fi
  ok "runtime dotenv written from $FROM_SOPS: $TARGET"
  exit 0
fi

# ─── generated values ───────────────────────────────────────────────────────
if [ -z "$DOMAIN" ]; then
  if [ -t 0 ]; then
    printf 'Public hostname for this deployment (e.g. crm.example.com): ' >&2
    read -r DOMAIN
  else
    die "--domain is required when stdin is not a terminal"
  fi
fi
case "$DOMAIN" in
  ""|*" "*) die "a real hostname is required, got: '$DOMAIN'" ;;
  *example.com*|CHANGE_ME*) die "refusing a placeholder hostname: $DOMAIN" ;;
esac

command -v openssl >/dev/null 2>&1 || die "openssl is required to generate secrets"
rand() { openssl rand -base64 48 | tr -d '\n=' | tr '+/' '-_'; }

# A credential that an APPLICATION will accept, not just one that looks random.
# rand() guarantees none of the character classes a password policy asks for: its
# alphabet is letters, digits, '-' and '_', and a run whose 64 characters happen to
# contain neither '-' nor '_' has no character outside [A-Za-z0-9] at all. That
# produced a fixture credential the auth service refused with 422 "At least one
# special character" on the tenth deploy drill, and it would have done so about one
# run in seven - the kind of failure that gets written off as flakiness and re-run
# until it is green. So the classes are appended rather than hoped for, in one
# helper, so every generated credential in this file carries the same guarantee.
policy_password() {
  printf '%sAa9!%s\n' \
    "$(openssl rand -base64 32 | tr -d '\n=+/' | cut -c1-20)" \
    "$(openssl rand -hex 2)"
}

# ─── registry namespace ─────────────────────────────────────────────────────
# Every image reference in docker-compose.prod.yml is built from GHCR_OWNER, and
# CI pushes to ghcr.io/<lowercased repository owner>. Deriving it from the git
# remote is what keeps the two equal; a mismatch 404s on every image and reads as
# "CI has not built this commit yet".
owner_from_remote() {
  local url owner
  url="$(git config --get remote.origin.url 2>/dev/null || true)"
  case "$url" in
    *github.com[:/]*) ;;
    *) return 1 ;;
  esac
  owner="${url#*github.com}"
  owner="${owner#:}"
  owner="${owner#/}"
  owner="${owner%%/*}"
  [ -n "$owner" ] || return 1
  printf '%s' "$owner" | tr '[:upper:]' '[:lower:]'
}
GHCR_OWNER_VALUE="${GHCR_OWNER:-}"
[ -n "$GHCR_OWNER_VALUE" ] || GHCR_OWNER_VALUE="$(owner_from_remote || true)"
if [ -z "$GHCR_OWNER_VALUE" ]; then
  die "cannot determine the registry namespace: no GHCR_OWNER was given and this clone has no GitHub remote.
       CI pushes images to ghcr.io/<lowercased repository owner> and docker-compose.prod.yml
       builds every image reference from GHCR_OWNER, so a wrong value 404s on every image.
       Re-run with the owner named: sudo env GHCR_OWNER=<owner> scripts/prod/secrets-init.sh --domain <hostname>"
fi
case "$GHCR_OWNER_VALUE" in
  *[!A-Za-z0-9._-]*) die "GHCR_OWNER='$GHCR_OWNER_VALUE' is not a valid registry namespace (lowercase letters, digits, dot, dash, underscore)" ;;
esac

umask 077
mkdir -p "$(dirname "$TARGET")"
tmp="$(mktemp "${TARGET}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

# OpenSearch refuses to start with the security plugin on unless this is set, and
# it rejects a password that is not strong: eight characters or more with an
# upper, a lower, a digit and a special character - the same shape the auth
# service's own policy asks for, so it comes from the same helper.
OPENSEARCH_INITIAL_ADMIN_PASSWORD=$(policy_password)
# Keycloak in production mode refuses to start without a hostname, and that
# hostname is what its tokens carry as the issuer. On a host, DOMAIN is the
# answer, and strict hostname resolution stays on so a spoofed Host header cannot
# rewrite the issuer. CI has no public hostname: the cold start gate exports
# KC_HOSTNAME_STRICT=false for its own run, which is why the default here is the
# strict one.
KEYCLOAK_HOSTNAME=${DOMAIN}
KC_HOSTNAME_STRICT=true

cat > "$tmp" <<EOF
# Nexus production runtime configuration.
# Generated by scripts/prod/secrets-init.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ).
# This file must live OUTSIDE the repository and stay mode 0600.
# IMAGE_TAG / GIT_SHA are set by scripts/prod/deploy.sh at deploy time.

DOMAIN=${DOMAIN}
PUBLIC_IP=${PUBLIC_IP}

# Registry namespace the release images live under. CI pushes to
# ghcr.io/<lowercased repository owner>; every image reference in
# docker-compose.prod.yml is built from this value, so it has to match or the
# deploy pulls repositories that do not exist. Derived from this clone's git
# remote by the script, and overridable by exporting GHCR_OWNER before it runs.
GHCR_OWNER=${GHCR_OWNER_VALUE}

POSTGRES_PASSWORD=$(rand)
# The application connects as this non-owner role, so row-level security
# applies to it. scripts/db/apply-rls.sh (the security slice) creates and grants
# it during the deploy; migrations keep running as POSTGRES_USER.
POSTGRES_APP_USER=nexus_app
POSTGRES_APP_PASSWORD=$(rand)
# outbox-relay's own role. It is NOBYPASSRLS and reads across tenants through a
# policy bound to it on the outbox tables only; scripts/db/apply-rls.sh creates
# it alongside the application role.
POSTGRES_RELAY_USER=nexus_relay
POSTGRES_RELAY_PASSWORD=$(rand)
# The cross-tenant sweep role. As of 2026-12-16 no service connects as it: every
# sweep asks nexus_active_tenants() which tenants have work and binds each one on
# the tenant-scoped client, so the per-service SWEEPER_DATABASE_URLs are out of the
# deploy. The role and this password stay, because the deploy still proves them:
# scripts/db/apply-rls.sh creates the role and sets this password, deploy.sh
# hard-fails when POSTGRES_SWEEPER_PASSWORD is absent, and
# scripts/prod/verify-rls-posture.sh logs in as the role. Removing the role is a
# later change and takes that login check with it.
POSTGRES_SWEEPER_USER=nexus_sweeper
POSTGRES_SWEEPER_PASSWORD=$(rand)
REDIS_PASSWORD=$(rand)
MINIO_ROOT_PASSWORD=$(rand)
JWT_SECRET=$(rand)
INTERNAL_SERVICE_TOKEN=$(rand)
ENCRYPTION_MASTER_KEY=$(openssl rand -base64 32 | tr -d '\n')
AUDIT_RECOVERY_KEY=$(openssl rand -base64 32 | tr -d '\n')
# Independent AES key. Keep this exact value across upgrades and restores.
INTEGRATION_ENCRYPTION_KEY=$(openssl rand -base64 24 | tr -d '\n')
NEXUS_EXTERNAL_PROVIDERS_ENABLED=false
KEYCLOAK_ADMIN_PASSWORD=$(rand)
KEYCLOAK_HOSTNAME=$(printf '%s' "$KEYCLOAK_HOSTNAME")
KC_HOSTNAME_STRICT=$(printf '%s' "$KC_HOSTNAME_STRICT")
OPENSEARCH_INITIAL_ADMIN_PASSWORD=$(printf '%s' "$OPENSEARCH_INITIAL_ADMIN_PASSWORD")
GRAFANA_ADMIN_PASSWORD=$(rand)
MEILI_MASTER_KEY=$(rand)

# Credential the tenant smoke test signs in to its two fixed fixture workspaces
# with (scripts/prod/tenant-smoke.sh). It has to be stable across deploys, which
# is why it is generated once here and must survive: the deploy stops rather
# than skipping the smoke test when it is missing.
# It is a credential an application checks, so it is generated by the helper that
# guarantees the classes the policy requires, not by rand().
NEXUS_SMOKE_PASSWORD=$(policy_password)

# Tenant-isolation posture this host installs (scripts/prod/deploy.sh). Left
# empty on purpose: it is a product decision, not a value a generator can pick.
#   policies   every table with a tenantId column gets a tenant policy and the
#              non-owner application role is bound by it. Launch posture.
#   enforced   the same, plus FORCE ROW LEVEL SECURITY, which extends the
#              policies to the table owner as well.
#   role-only  creates the application role and installs no policies: the
#              database enforces nothing and isolation rests on application code.
#   off        installs nothing and creates no application role, so the deploy's
#              posture gate stops it and nothing can serve.
# scripts/prod/preflight.sh fails while this is empty. Set it before deploying.
NEXUS_RLS_POSTURE=

# Provider keys are optional; leave blank to keep those integrations off.
APOLLO_KEY=
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=

# Nightly encrypted backup (scripts/nexus-backup.sh). Fill these in before
# enabling the backup timer; the deploy does not need them.
BACKUP_AGE_RECIPIENT=
BACKUP_AGE_IDENTITY_FILE=/root/.config/sops/age/nexus-prod-keys.txt
BACKUP_RCLONE_DEST=
BACKUP_LOCAL_DIR=/var/backups/nexus
BACKUP_LOCAL_RETENTION_DAYS=7
BACKUP_REMOTE_RETENTION_DAYS=30
BACKUP_PGHOST=
BACKUP_PGPORT=5432
BACKUP_PGUSER=nexus
BACKUP_PGPASSWORD=
MINIO_ROOT_USER=nexus
MINIO_ENDPOINT=http://127.0.0.1:9000
MEILI_URL=http://127.0.0.1:7700

# Backup and restore evidence.
PG_SNAPSHOT_DIR=/var/backups/nexus/snapshots
PG_SNAPSHOT_KEEP=5

# Capacity and alert delivery.
CAPACITY_ALERT_WEBHOOK_URL=
ALERT_WEBHOOK_URL=
SLACK_WEBHOOK_URL=
EOF

chmod 600 "$tmp"

# ─── per-service datasource URLs ─────────────────────────────────────────────
# Every service in the stack that has committed migrations needs its datasource
# variable in this file: scripts/prod/migrate.sh refuses to migrate a service
# whose URL is missing, and scripts/prod/preflight.sh fails the deploy on the
# same condition before anything on the host is touched.
#
# The list is derived, not written out here. nexus_migration_service_vars walks
# the services in the stack that carry migrations, and nexus_db_name_for_var
# reads the database each one connects to out of the compose files. A hardcoded
# list would drift the first time a service is added, and the drift would surface
# as a deploy that stops on a host nobody changed.
#
# The URL names the application role, because that is what this file says the
# application connects as. migrate.sh rewrites the credential to the owning role
# inside the one-off migration container; DDL never runs as the application role
# and never goes through pgbouncer.
APP_USER_VALUE="$(dotenv_value POSTGRES_APP_USER "$tmp")"
APP_PW_VALUE="$(dotenv_value POSTGRES_APP_PASSWORD "$tmp")"
if [ -z "$APP_USER_VALUE" ] || [ -z "$APP_PW_VALUE" ]; then
  die "the generated file has no application role credential, so the datasource URLs cannot be built"
fi

{
  printf '\n# Per-service datasource URLs, read by scripts/prod/migrate.sh.\n'
  printf '# Derived from the migration manifest and the compose files.\n'
} >> "$tmp"

DS_MISSING=""
DS_COUNT=0
while read -r svc var; do
  [ -n "$svc" ] || continue
  if ! db="$(nexus_db_name_for_var "$var" "$svc")"; then
    DS_MISSING="$DS_MISSING $svc:$var"
    continue
  fi
  printf '%s=postgresql://%s:%s@postgres:5432/%s\n' "$var" "$APP_USER_VALUE" "$APP_PW_VALUE" "$db" >> "$tmp"
  DS_COUNT=$((DS_COUNT + 1))
done < <(nexus_migration_service_vars "$REPO_ROOT")
if [ -n "$DS_MISSING" ]; then
  die "could not find the database these services connect to in the compose files:$DS_MISSING
       add the missing <SERVICE>_DATABASE_URL line to docker-compose.yml, or this host would be
       built without a URL the migration step requires"
fi
[ "$DS_COUNT" -gt 0 ] || die "resolved no migration services, so no datasource URLs were written; refusing to write a file the deploy will reject"

# Sanity: every critical value is present and not a placeholder.
missing=""
for name in DOMAIN POSTGRES_PASSWORD POSTGRES_APP_PASSWORD POSTGRES_RELAY_PASSWORD POSTGRES_SWEEPER_PASSWORD REDIS_PASSWORD MINIO_ROOT_PASSWORD JWT_SECRET INTERNAL_SERVICE_TOKEN ENCRYPTION_MASTER_KEY INTEGRATION_ENCRYPTION_KEY KEYCLOAK_ADMIN_PASSWORD GRAFANA_ADMIN_PASSWORD MEILI_MASTER_KEY GHCR_OWNER NEXUS_SMOKE_PASSWORD; do
  is_placeholder "$(dotenv_value "$name" "$tmp")" && missing="$missing $name"
done
[ -z "$missing" ] || die "generated file is missing values for:$missing"

mv "$tmp" "$TARGET"
chmod 600 "$TARGET"
trap - EXIT

"$HERE/mesh-keys.sh" --out "$MESH_DIR" || die "mesh signing keys could not be generated; the dotenv was written and is intact, rerun with --mesh-keys-only after fixing the cause"

step "runtime dotenv written"
printf '  path: %s\n' "$TARGET" >&2
printf '  datasource URLs: %s (one per service in the stack that has migrations)\n' "$DS_COUNT" >&2
printf '  posture: not set; choose one in the file before deploying (preflight fails while it is empty)\n' >&2
printf '  mode: %s\n' "$(stat -c '%a' "$TARGET")" >&2
printf '  keys: %s\n' "$(grep -cE '^[A-Za-z_][A-Za-z0-9_]*=' "$TARGET")" >&2
cat >&2 <<'NEXT'

  Secret values were not printed and are not recoverable from this output.
  Next steps:
    1. verify the host can deploy:  sudo scripts/prod/deploy.sh --dry-run
    2. keep a recovery copy (optional, recommended):
         cp TARGET ./secrets/prod.env && scripts/sops-encrypt.sh secrets/prod.env secrets/prod.env.sops.env && rm secrets/prod.env
       (requires an age recipient in .sops.yaml; see docs/SECRETS.md)
    3. fill BACKUP_* in the file before enabling the nightly backup timer
NEXT
