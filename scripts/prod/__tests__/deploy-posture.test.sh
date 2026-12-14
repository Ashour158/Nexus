#!/usr/bin/env bash
# Two things the deploy must not get wrong again, both found by the deploy drill on
# 2026-12-14:
#
#   1. The declared posture must be the one that runs. A host whose dotenv said
#      "policies" deployed with "off" and installed no policies, because the deploy
#      read the shell environment only.
#   2. The posture gate reads SWEEPER_PW whether or not the posture step assigned
#      it. With posture off it never did, and `set -u` ended the deploy on an
#      unbound variable instead of letting the gate say the posture was wrong.
#
# The first is tested through the real resolve_posture() in lib.sh. The second runs
# the gate block from deploy.sh itself, extracted between its markers, under the
# same `set -uo pipefail` the deploy runs with.
#
#   bash scripts/prod/__tests__/deploy-posture.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
DEPLOY="$REPO/scripts/prod/deploy.sh"
LIB="$REPO/scripts/prod/lib.sh"
[ -f "$DEPLOY" ] && [ -f "$LIB" ] || { echo "FAIL: missing deploy.sh or lib.sh" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
GATE="$TMP/gate-block.sh"
sed -n '/^# >>> posture gate/,/^# <<< posture gate/p' "$DEPLOY" > "$GATE"
[ -s "$GATE" ] || { echo "FAIL: could not extract the posture gate from deploy.sh" >&2; exit 1; }

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*"; }

# ── 1. resolve_posture ──────────────────────────────────────────────────────
posture_of() {  # <dotenv-value|-> <env-value|->
  local dotenv="$1" env="$2" f="$TMP/env"
  : > "$f"
  [ "$dotenv" = "-" ] || printf 'NEXUS_RLS_POSTURE=%s\n' "$dotenv" >> "$f"
  (
    set -uo pipefail
    . "$LIB" >/dev/null 2>&1
    NEXUS_ENV_FILE="$f"
    if [ "$env" = "-" ]; then unset NEXUS_RLS_POSTURE; else NEXUS_RLS_POSTURE="$env"; fi
    resolve_posture
  )
}

out="$(posture_of policies -)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = "policies" ]; then
  ok "the dotenv's posture is the one that runs"
else
  echo "FAIL case 1: rc=$rc out='$out' (want policies)"; fails=$((fails+1))
fi

out="$(posture_of - role-only)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = "role-only" ]; then
  ok "with no posture in the dotenv, the environment is the fallback"
else
  echo "FAIL case 2: rc=$rc out='$out' (want role-only)"; fails=$((fails+1))
fi

out="$(posture_of enforced off)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = "enforced" ]; then
  ok "when both are set the dotenv wins, because the posture is declared per host"
else
  echo "FAIL case 3: rc=$rc out='$out' (want enforced)"; fails=$((fails+1))
fi

out="$(posture_of - -)"; rc=$?
if [ "$rc" -eq 0 ] && [ "$out" = "off" ]; then
  ok "neither set: off, the documented default"
else
  echo "FAIL case 4: rc=$rc out='$out' (want off)"; fails=$((fails+1))
fi

# ── 2. the gate under set -u with no sweeper password ───────────────────────
out="$(
  ( set -uo pipefail
    step() { :; }
    ok()   { printf 'ok   %s\n' "$*"; }
    fail() { printf 'FAIL %s\n' "$*"; }
    on_failure() { printf 'STOPPED at %s\n' "$1"; exit 9; }
    HERE="$TMP/here"; mkdir -p "$HERE"
    cat > "$HERE/verify-rls-posture.sh" <<'VERIFY'
#!/usr/bin/env bash
printf 'verify-rls-posture: posture=%s sweeper_password=%s\n' "$2" "${NEXUS_SWEEPER_DB_PASSWORD:-<empty>}"
exit 1
VERIFY
    chmod +x "$HERE/verify-rls-posture.sh"
    APP_PW=pw; RELAY_PW=pw
    # The deploy defaults this at the top of the script, so the gate can never see it
    # unbound; mirrored here so the case tests the gate's behaviour with an empty
    # password, which is what the drill hit once the crash was out of the way.
    unset SWEEPER_PW
    SWEEPER_PW="${SWEEPER_PW:-}"
    POSTURE=off
    RLS_FILE_ARGS=()
    RLS_ARGS=()
    # shellcheck disable=SC1090
    . "$GATE"
    printf 'REACHED END\n'
  ) 2>&1
)"; rc=$?
if [ "$rc" -eq 9 ] && grep -q 'verify-rls-posture: posture=off sweeper_password=<empty>' <<< "$out" \
   && grep -q 'STOPPED at tenant isolation posture gate' <<< "$out" \
   && ! grep -q 'unbound variable' <<< "$out"; then
  ok "with posture off and no sweeper password, the gate speaks rather than set -u killing the deploy"
else
  echo "FAIL case 5: rc=$rc out=$(tr '\n' '|' <<< "$out")"; fails=$((fails+1))
fi

[ "$fails" -eq 0 ] || { echo "$fails case(s) failed" >&2; exit 1; }
echo "all cases passed"
