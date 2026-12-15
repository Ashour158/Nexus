#!/usr/bin/env bash
# What this proves, and why it exists:
#
# scripts/prod/secrets-init.sh generates the credential the tenant smoke test signs
# in with. It used rand(), whose alphabet is letters, digits, '-' and '_', while the
# auth service's password policy requires an upper, a lower, a digit and a character
# outside [A-Za-z0-9]. A run whose 64 characters contain neither '-' nor '_' has no
# such character, and the service answers 422 "At least one special character". The
# tenth deploy drill (run 49444256660) failed exactly that way, on the first request
# of the journey, and it would have done so about one run in seven.
#
# That is the worst shape a defect can take: intermittent by construction, so in a
# week it would have been written off as flakiness and re-run until green. So the
# guarantee is tested here rather than asserted in a comment.
#
# The rule is not copied. The regexes and the minimum length are read out of
# packages/security/src/password-hash.ts, the function the service actually calls,
# and applied to every generated credential. If that policy changes, this test
# changes with it; if someone edits the generator back to rand(), this test reds.
#
#   bash scripts/prod/__tests__/secrets-init-password.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
SECRETS="$REPO/scripts/prod/secrets-init.sh"
POLICY="$REPO/packages/security/src/password-hash.ts"
[ -f "$SECRETS" ] || { echo "FAIL: missing $SECRETS" >&2; exit 1; }
[ -f "$POLICY" ] || { echo "FAIL: missing $POLICY" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ── the rule, read from the application ─────────────────────────────────────
MIN_LEN="$(sed -n 's/^export const MIN_PASSWORD_LENGTH = \([0-9]\{1,\}\);.*/\1/p' "$POLICY" | head -1)"
[ -n "$MIN_LEN" ] || { echo "FAIL: could not read MIN_PASSWORD_LENGTH from $POLICY" >&2; exit 1; }
# Each of these is a regex the policy applies: the classes it requires and the one
# it refuses. Extracted, not retyped.
mapfile -t RULE < <(grep -oE '/\[[^]]*\]/' "$POLICY")
[ "${#RULE[@]}" -ge 4 ] || { echo "FAIL: expected the policy's character-class regexes in $POLICY, found ${#RULE[@]}" >&2; exit 1; }
# grep -oE hands back the literal with its slashes; strip them so each value is the
# pattern the policy actually applies.
strip_slashes() { local p="${1#/}"; printf '%s' "${p%/}"; }
UPPER="$(strip_slashes "${RULE[0]}")"
LOWER="$(strip_slashes "${RULE[1]}")"
DIGIT="$(strip_slashes "${RULE[2]}")"
SPECIAL="$(strip_slashes "${RULE[3]}")"

echo "policy: min ${MIN_LEN}, upper ${UPPER}, lower ${LOWER}, digit ${DIGIT}, special ${SPECIAL}"

# ── the generator, read from the deploy script ──────────────────────────────
sed -n '/^policy_password()/,/^}/p' "$SECRETS" > "$TMP/policy_password.sh"
[ -s "$TMP/policy_password.sh" ] || { echo "FAIL: secrets-init.sh has no policy_password()" >&2; exit 1; }
# shellcheck disable=SC1090
. "$TMP/policy_password.sh"

fails=0
ok()   { printf 'ok   %s\n' "$*"; }
bad_t() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# ── a few hundred credentials, every one checked against the rule ───────────
N=300
short=0; missing_upper=0; missing_lower=0; missing_digit=0; missing_special=0
i=0
while [ "$i" -lt "$N" ]; do
  i=$((i + 1))
  pw="$(policy_password)"
  [ "${#pw}" -ge "$MIN_LEN" ] || short=$((short + 1))
  grep -Eq "$UPPER"   <<< "$pw" || missing_upper=$((missing_upper + 1))
  grep -Eq "$LOWER"   <<< "$pw" || missing_lower=$((missing_lower + 1))
  grep -Eq "$DIGIT"   <<< "$pw" || missing_digit=$((missing_digit + 1))
  grep -Eq "$SPECIAL" <<< "$pw" || missing_special=$((missing_special + 1))
done

[ "$short" -eq 0 ] && ok "${N} credentials, every one at least ${MIN_LEN} characters" \
  || bad_t "${short} of ${N} credentials were shorter than ${MIN_LEN}"
[ "$missing_upper" -eq 0 ] && ok "${N} credentials, every one has an uppercase letter" \
  || bad_t "${missing_upper} of ${N} credentials had no uppercase letter"
[ "$missing_lower" -eq 0 ] && ok "${N} credentials, every one has a lowercase letter" \
  || bad_t "${missing_lower} of ${N} credentials had no lowercase letter"
[ "$missing_digit" -eq 0 ] && ok "${N} credentials, every one has a digit" \
  || bad_t "${missing_digit} of ${N} credentials had no digit"
[ "$missing_special" -eq 0 ] && ok "${N} credentials, every one has a character outside [A-Za-z0-9]" \
  || bad_t "${missing_special} of ${N} credentials had no character outside [A-Za-z0-9]"

# ── the guarantee is not luck: rand() itself fails the same rule ────────────
# The case above passes for any generator that happens to be long. This one pins
# the reason the helper exists, and it reds if the class-appending is removed and
# rand() is used instead: over the same number of draws rand() has no character
# outside [A-Za-z0-9] often enough to matter.
sed -n "/^rand() {/,/^}/p" "$SECRETS" > "$TMP/rand.sh"
if [ -s "$TMP/rand.sh" ]; then
  # shellcheck disable=SC1090
  . "$TMP/rand.sh"
  rand_missing=0
  i=0
  while [ "$i" -lt "$N" ]; do
    i=$((i + 1))
    pw="$(rand)"
    grep -Eq "$SPECIAL" <<< "$pw" || rand_missing=$((rand_missing + 1))
  done
  if [ "$rand_missing" -gt 0 ]; then
    ok "rand() alone fails the policy on ${rand_missing} of ${N} draws, which is why the helper appends the classes"
  else
    bad_t "rand() passed the policy on all ${N} draws, so this test no longer proves the helper is needed - check the rule extraction"
  fi
else
  bad_t "secrets-init.sh has no rand(), so the comparison this test rests on is gone"
fi

# ── both generated credentials come from the helper ─────────────────────────
if grep -q '^NEXUS_SMOKE_PASSWORD=$(policy_password)' "$SECRETS"; then
  ok "the smoke credential is generated by policy_password"
else
  bad_t "NEXUS_SMOKE_PASSWORD is not generated by policy_password: $(grep -m1 '^NEXUS_SMOKE_PASSWORD=' "$SECRETS")"
fi
if grep -q '^OPENSEARCH_INITIAL_ADMIN_PASSWORD=$(policy_password)' "$SECRETS"; then
  ok "the OpenSearch password is generated by policy_password"
else
  bad_t "OPENSEARCH_INITIAL_ADMIN_PASSWORD is not generated by policy_password: $(grep -m1 '^OPENSEARCH_INITIAL_ADMIN_PASSWORD=' "$SECRETS")"
fi

if [ "$fails" -gt 0 ]; then
  printf '\n%d case(s) failed\n' "$fails" >&2
  exit 1
fi
printf '\nall cases passed\n'
