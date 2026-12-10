#!/bin/sh
set -eu

die() { printf '[install-backup-timer] ERROR: %s\n' "$*" >&2; exit 1; }
case "${1:-}" in -h|--help) printf 'Usage: sudo sh scripts/install-backup-timer.sh\nRequires a git clone of this repo.\n'; exit 0;; "") ;; *) die "unknown argument: $1";; esac
[ "$(id -u)" -eq 0 ] || die "run as root on the host"
repo=${NEXUS_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
[ -f "$repo/scripts/nexus-backup.sh" ] || die "missing $repo/scripts/nexus-backup.sh"
ENV_FILE=/etc/nexus/prod.env BACKUP_AGE_IDENTITY_FILE=/root/.config/sops/age/nexus-prod-keys.txt sh "$repo/scripts/nexus-backup.sh" --preflight
install -d -m 0755 /etc/systemd/system
sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/nexus-backup.service" > /etc/systemd/system/nexus-backup.service
chmod 0644 /etc/systemd/system/nexus-backup.service
sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/nexus-backup.timer" > /etc/systemd/system/nexus-backup.timer
chmod 0644 /etc/systemd/system/nexus-backup.timer
systemctl daemon-reload
systemctl enable --now nexus-backup.timer
systemctl is-enabled nexus-backup.timer >/dev/null
systemctl is-active nexus-backup.timer >/dev/null
systemctl list-timers nexus-backup.timer --no-pager
