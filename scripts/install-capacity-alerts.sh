#!/bin/sh
set -eu

die() { printf '[install-capacity-alerts] ERROR: %s\n' "$*" >&2; exit 1; }
case "${1:-}" in -h|--help) printf 'Usage: sudo sh scripts/install-capacity-alerts.sh\nRequires a git clone of this repo.\n'; exit 0;; "") ;; *) die "unknown argument: $1";; esac
[ "$(id -u)" -eq 0 ] || die "run as root on the host"
repo=${NEXUS_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
[ -x "$repo/scripts/check-capacity.sh" ] || [ -f "$repo/scripts/check-capacity.sh" ] || die "missing $repo/scripts/check-capacity.sh"
ENV_FILE=/etc/nexus/prod.env sh "$repo/scripts/check-capacity.sh" --preflight
install -d -m 0755 /etc/systemd/system
sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/nexus-capacity-check.service" > /etc/systemd/system/nexus-capacity-check.service
chmod 0644 /etc/systemd/system/nexus-capacity-check.service
sed "s#@NEXUS_REPO@#$repo#g" "$repo/infrastructure/systemd/nexus-capacity-check.timer" > /etc/systemd/system/nexus-capacity-check.timer
chmod 0644 /etc/systemd/system/nexus-capacity-check.timer
systemctl daemon-reload
systemctl enable --now nexus-capacity-check.timer
systemctl is-enabled nexus-capacity-check.timer >/dev/null
systemctl is-active nexus-capacity-check.timer >/dev/null
systemctl list-timers nexus-capacity-check.timer --no-pager
