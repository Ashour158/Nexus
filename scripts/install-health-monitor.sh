#!/bin/sh
# Install the scheduled health + backup-freshness checks as systemd timers.
#
#   sudo sh scripts/install-health-monitor.sh
#
# Idempotent: re-running reinstalls and restarts the timers.
set -eu

die() { printf '[install-health-monitor] ERROR: %s\n' "$*" >&2; exit 1; }
case "${1:-}" in
  -h|--help) printf 'Usage: sudo sh scripts/install-health-monitor.sh\nRequires a git clone of this repo and /etc/nexus/prod.env.\n'; exit 0 ;;
  "") ;;
  *) die "unknown argument: $1" ;;
esac
[ "$(id -u)" -eq 0 ] || die "run as root on the host"
repo=${NEXUS_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
[ -d "$repo" ] || die "repo not found at $repo"
[ -f "$repo/scripts/run-healthcheck.sh" ] || die "missing $repo/scripts/run-healthcheck.sh"
[ -f "$repo/scripts/check-backup-freshness.sh" ] || die "missing $repo/scripts/check-backup-freshness.sh"
[ -f /etc/nexus/prod.env ] || die "missing /etc/nexus/prod.env (run scripts/prod/secrets-init.sh first)"

# Prove the checks run before scheduling them; a broken timer is invisible.
ENV_FILE=/etc/nexus/prod.env sh "$repo/scripts/check-backup-freshness.sh" --preflight \
  || die "backup freshness preflight failed; fix the configuration above first"

install -d -m 0755 /etc/systemd/system /var/log/nexus
for unit in nexus-healthcheck.service nexus-healthcheck.timer nexus-backup-freshness.service nexus-backup-freshness.timer; do
  sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/$unit" > "/etc/systemd/system/$unit"
  chmod 0644 "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable --now nexus-healthcheck.timer nexus-backup-freshness.timer
systemctl is-enabled nexus-healthcheck.timer >/dev/null
systemctl is-active nexus-healthcheck.timer >/dev/null
systemctl is-enabled nexus-backup-freshness.timer >/dev/null
systemctl is-active nexus-backup-freshness.timer >/dev/null
printf '[install-health-monitor] installed and started:\n'
systemctl list-timers nexus-healthcheck.timer nexus-backup-freshness.timer --no-pager
