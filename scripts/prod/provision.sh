#!/usr/bin/env bash
# Prepare a fresh Linux host to run Nexus. Idempotent, and read-only by default.
#
#   sudo scripts/prod/provision.sh            # check only: report what is missing
#   sudo scripts/prod/provision.sh --apply    # install and configure what is missing
#
# What it sets up on a fresh VPS:
#   - Docker Engine and the Compose v2 plugin (>= 2.20)
#   - the small command set the deploy needs: curl, git, jq, openssl, gettext-base
#   - vm.max_map_count=262144, which Kafka and OpenSearch need (persisted)
#   - /etc/nexus (0700) for the runtime dotenv
#
# It does not touch application data, does not start the stack, and does not
# write any secret. After it succeeds:
#   sudo scripts/prod/secrets-init.sh --domain <hostname>
#   sudo scripts/prod/deploy.sh --dry-run
#   sudo scripts/prod/deploy.sh
#
# Exit codes: 0 ready, 1 something is missing (check mode) or a step failed.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/prod/lib.sh
. "$HERE/lib.sh"

APPLY=0
MIN_MEM_MB="${MIN_MEM_MB:-7900}"
MIN_DISK_GB="${MIN_DISK_GB:-20}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --min-mem-mb) MIN_MEM_MB="${2:-7900}"; shift 2 ;;
    -h|--help) sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

MISSING=0
note() { printf '[%s]   ok   %s\n' "$(_nexus_ts)" "$*" >&2; }
miss() { printf '[%s]  MISS  %s\n' "$(_nexus_ts)" "$*" >&2; MISSING=$((MISSING + 1)); }
plan() { printf '[%s]  todo  %s\n' "$(_nexus_ts)" "$*" >&2; }

step "host"
printf '  kernel   %s\n' "$(uname -sr)" >&2
printf '  distro   %s\n' "$( (. /etc/os-release 2>/dev/null && printf '%s %s' "${ID:-unknown}" "${VERSION_ID:-}") || echo unknown)" >&2

# Package manager decides the install commands we print.
PKG=""
if command -v apt-get >/dev/null 2>&1; then PKG=apt
elif command -v dnf >/dev/null 2>&1; then PKG=dnf
elif command -v yum >/dev/null 2>&1; then PKG=yum
fi

install_hint() {
  case "$PKG" in
    apt) printf 'apt-get update && apt-get install -y %s' "$1" ;;
    dnf) printf 'dnf install -y %s' "$1" ;;
    yum) printf 'yum install -y %s' "$1" ;;
    *)   printf 'install %s with your package manager' "$1" ;;
  esac
}

step "resources"
mem_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
if [ "${mem_mb:-0}" -lt "$MIN_MEM_MB" ]; then
  miss "${mem_mb}MB RAM; the full stack (Postgres, Kafka, OpenSearch, ClickHouse, 30+ services) needs about ${MIN_MEM_MB}MB. Add memory or move data services off this host with NEXUS_TARGET_KIND=managed"
else
  note "${mem_mb}MB RAM"
fi

disk_gb="$(df -Pk / | awk 'NR==2 {printf "%d", $4/1024/1024}')"
if [ "${disk_gb:-0}" -lt "$MIN_DISK_GB" ]; then
  miss "${disk_gb}GB free on /; ${MIN_DISK_GB}GB is the working minimum for images, backups and logs"
else
  note "${disk_gb}GB free on /"
fi

map_count="$(sysctl -n vm.max_map_count 2>/dev/null || echo 0)"
if [ "${map_count:-0}" -lt 262144 ]; then
  miss "vm.max_map_count=$map_count; Kafka and OpenSearch need 262144"
else
  note "vm.max_map_count=$map_count"
fi

step "commands"
need_pkgs=""
command -v docker >/dev/null 2>&1 || { miss "docker not installed"; need_pkgs="$need_pkgs docker"; }
if command -v docker >/dev/null 2>&1; then
  if ! docker info >/dev/null 2>&1; then
    miss "the docker daemon is not reachable (start it: systemctl enable --now docker; and run as root or in the docker group)"
  else
    note "docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?')"
  fi
  if docker compose version >/dev/null 2>&1; then
    cv="$(docker compose version --short 2>/dev/null || echo 0)"
    major="${cv%%.*}"; minor="$(printf '%s' "$cv" | cut -d. -f2)"
    if [ "${major:-0}" -lt 2 ] || { [ "${major:-0}" -eq 2 ] && [ "${minor:-0}" -lt 20 ]; }; then
      miss "docker compose $cv is too old; 2.20+ is required (docker-compose-plugin)"
    else
      note "docker compose $cv"
    fi
  else
    miss "the docker compose v2 plugin is missing"
  fi
fi

# Command name -> package name. Adding the command name itself would make
# `apt-get install envsubst` fail: the package is gettext-base.
pkg_for() {
  case "$1" in
    envsubst) echo gettext-base ;;
    psql)     echo postgresql-client ;;
    flock)    echo util-linux ;;
    *)        echo "$1" ;;
  esac
}
for c in curl git jq openssl envsubst flock psql; do
  if ! command -v "$c" >/dev/null 2>&1; then
    miss "missing command: $c"
    p="$(pkg_for "$c")"
    case " $need_pkgs " in *" $p "*) ;; *) need_pkgs="$need_pkgs $p" ;; esac
  fi
done

step "directories"
if [ -d /etc/nexus ]; then
  note "/etc/nexus exists (mode $(stat -c '%a' /etc/nexus))"
else
  miss "/etc/nexus does not exist (holds the runtime dotenv, mode 0700)"
fi

step "time sync"
if command -v timedatectl >/dev/null 2>&1; then
  ntp_state="$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
  if grep -qx yes <<< "$ntp_state"; then
    note "clock is synchronised"
  else
    miss "clock is not NTP-synchronised; TLS and JWT expiry depend on it"
  fi
else
  plan "timedatectl not available; confirm the clock is synchronised another way"
fi

if [ "$APPLY" -ne 1 ]; then
  step "check only"
  printf '  %s item(s) need attention. Re-run with --apply to fix the ones below.\n' "$MISSING" >&2
  [ -n "${need_pkgs// /}" ] && printf '  packages: %s\n' "$(install_hint "$need_pkgs")" >&2
  exit "$([ "$MISSING" -eq 0 ] && echo 0 || echo 1)"
fi

[ "$(id -u)" -eq 0 ] || die "--apply must run as root"
[ -n "$PKG" ] || die "no supported package manager (apt, dnf, yum). Install docker, the compose plugin, curl, git, jq, openssl and gettext-base by hand, then re-run without --apply."

step "applying"

if ! command -v docker >/dev/null 2>&1; then
  log "installing Docker Engine"
  curl -fsSL https://get.docker.com | sh || die "Docker install failed"
fi
if ! docker compose version >/dev/null 2>&1; then
  log "installing the compose plugin"
  case "$PKG" in
    apt) apt-get update -qq && apt-get install -y docker-compose-plugin ;;
    *)   dnf install -y docker-compose-plugin || yum install -y docker-compose-plugin ;;
  esac || die "compose plugin install failed"
fi
if [ -n "${need_pkgs// /}" ]; then
  log "installing:$need_pkgs"
  case "$PKG" in
    apt) apt-get update -qq && apt-get install -y $need_pkgs ;;
    *)   dnf install -y $need_pkgs || yum install -y $need_pkgs ;;
  esac || die "package install failed for:$need_pkgs"
fi

systemctl enable --now docker >/dev/null 2>&1 || warn "could not enable the docker service; start it manually"

if [ "$(sysctl -n vm.max_map_count 2>/dev/null || echo 0)" -lt 262144 ]; then
  log "setting vm.max_map_count=262144"
  sysctl -w vm.max_map_count=262144 >/dev/null || die "could not set vm.max_map_count"
  # Persisting it is the part that survives a reboot, and a host that reports
  # itself ready while the setting evaporates on reboot is worse than one that
  # stops here: Kafka and OpenSearch fail to start after the reboot instead.
  printf 'vm.max_map_count=262144\n' > /etc/sysctl.d/99-nexus.conf \
    || die "could not write /etc/sysctl.d/99-nexus.conf; vm.max_map_count would not survive a reboot. Fix permissions and re-run"
  sysctl --system >/dev/null 2>&1 || warn "could not reload sysctl; the setting applies until reboot"
fi

install -d -m 0700 /etc/nexus || die "could not create /etc/nexus"
install -d -m 0755 /var/log/nexus /var/backups/nexus

step "host is ready"
cat >&2 <<NEXT
  Next, in this order:
    1. sudo scripts/prod/secrets-init.sh --domain <public hostname>
    2. sudo scripts/prod/deploy.sh --dry-run
    3. sudo scripts/prod/deploy.sh
  Point DNS for the hostname at this host before step 3, or the edge health
  check will fail on the TLS step.
NEXT
