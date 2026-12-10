#!/bin/sh
# Install the weekly restore-verification drill as a systemd timer.
#
#   sudo sh scripts/install-backup-verify-timer.sh
#
# The drill restores the newest nightly artifact and the newest pre-deploy
# snapshot into scratch containers/databases and compares them with their
# manifests. Nothing is written to production.
set -eu

die() { printf '[install-backup-verify-timer] ERROR: %s\n' "$*" >&2; exit 1; }
case "${1:-}" in
  -h|--help) printf 'Usage: sudo sh scripts/install-backup-verify-timer.sh\nRequires a git clone of this repo and /etc/nexus/prod.env.\n'; exit 0 ;;
  "") ;;
  *) die "unknown argument: $1" ;;
esac
[ "$(id -u)" -eq 0 ] || die "run as root on the host"
repo=${NEXUS_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
[ -d "$repo" ] || die "repo not found at $repo"
[ -f "$repo/scripts/prod/backup-verify.sh" ] || die "missing $repo/scripts/prod/backup-verify.sh"
[ -f /etc/nexus/prod.env ] || die "missing /etc/nexus/prod.env"

missing=""
for c in docker age mc rclone jq; do
  command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
[ -z "$missing" ] || die "the drill needs these commands on the host:$missing"

install -d -m 0755 /etc/systemd/system /var/log/nexus
for unit in nexus-backup-verify.service nexus-backup-verify.timer; do
  sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/$unit" > "/etc/systemd/system/$unit"
  chmod 0644 "/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable --now nexus-backup-verify.timer
systemctl is-enabled nexus-backup-verify.timer >/dev/null
systemctl is-active nexus-backup-verify.timer >/dev/null
printf '[install-backup-verify-timer] installed and started:\n'
systemctl list-timers nexus-backup-verify.timer --no-pager
