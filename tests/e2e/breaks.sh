#!/usr/bin/env bash
# The part that makes this suite worth having: three deliberate breaks, each in
# its own scratch copy of the tree, each expected to fail with a message that
# names the link it broke.
#
# A break that fails somewhere else - or does not fail at all - is reported as
# NOT PREDICTED and makes this script exit non-zero. That is the point: a break
# that produces a different failure than the one predicted is a link nobody
# understands yet.
#
# Usage:  ./breaks.sh [--keep]
# Requires: a built tree (packages/*/dist) and a Postgres on NEXUS_E2E_* urls,
# exactly as the suite itself does.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="${BREAK_WORK:-/tmp/nexus-breaks}"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1

fail=0
rows=()

# make_scratch <name> -> prints the path to a copy of the tree that shares
# node_modules with the original (a copy of node_modules would be several GB
# and the .prisma clients are resolved by relative path).
make_scratch() {
  local name="$1" dir="$WORK/$name"
  rm -rf "$dir"
  mkdir -p "$dir"
  tar -C "$ROOT" \
    --exclude=./node_modules --exclude=./.git --exclude=./tests/e2e/breaks.sh \
    -cf - . | tar -C "$dir" -xf -
  ln -s "$ROOT/node_modules" "$dir/node_modules"
  printf '%s' "$dir"
}

# run_break <name> <expected-link> <file> <sed-expression> <verification-grep>
run_break() {
  local name="$1" expected="$2" file="$3" expr="$4" verify="$5"
  local dir out msg status
  dir="$(make_scratch "$name")"

  sed -i "$expr" "$dir/$file"
  if ! grep -q "$verify" "$dir/$file"; then
    rows+=("$name|$expected|MUTATION DID NOT APPLY ($file)|NOT PREDICTED")
    fail=1
    return
  fi

  out="$WORK/$name.log"
  ( cd "$dir/tests/e2e" && timeout 300 npx vitest run core-loop -t 'walks lead' >"$out" 2>&1 )
  status=$?

  # The assertion message is the line that starts with the LINK label.
  msg="$(grep -m1 -o "LINK [^\"']*" "$out" | head -1)"
  if [ -z "$msg" ]; then
    msg="(no LINK assertion fired; see $out)"
  fi

  if [ $status -eq 0 ]; then
    rows+=("$name|$expected|SUITE PASSED WITH THE LINK BROKEN|NOT PREDICTED")
    fail=1
  elif printf '%s' "$msg" | grep -q "^$expected"; then
    rows+=("$name|$expected|$msg|AS PREDICTED")
  else
    rows+=("$name|$expected|$msg|NOT PREDICTED")
    fail=1
  fi

  [ $KEEP -eq 1 ] || rm -rf "$dir"
}

mkdir -p "$WORK"

# ── Break 1: the consumer that projects quote acceptance never starts ─────────
# server.ts:73 starts it and swallows a failure into a warn, so the service
# still boots healthy. The only thing that changes is that the read model stops
# updating - which is exactly the kind of break that ships.
run_break \
  "no-quote-projection" \
  "LINK quote.accepted->crm read model" \
  "services/crm-service/src/server.ts" \
  's|await startQuoteProjectionConsumer(prisma)|await Promise.resolve(null)|' \
  "await Promise.resolve(null)"

# ── Break 2: the approval gate approves without a record ─────────────────────
# Disable the discount-band contribution to the required approval level.
# Without another rule on this quote, PATCH would apply the proposed 25%
# discount and return success without ever opening the workflow.
run_break \
  "approval-without-record" \
  "LINK quote->approval" \
  "services/finance-service/src/services/quote-pricing.ts" \
  's/band\.required ? 1 : 0/0 \/\* skipped discount tier \*\//' \
  "skipped discount tier"

# ── Break 3: the paid invoice publishes nothing ──────────────────────────────
# invoices.service.ts:564 writes the invoice.paid outbox row inside the
# transaction that marks the invoice paid (#176). Dropping the write leaves the
# invoice PAID and every downstream reader blind, because the relay has nothing
# to publish.
run_break \
  "drop-invoice-paid" \
  "LINK invoice->payment" \
  "services/finance-service/src/services/invoices.service.ts" \
  "s|if (u.status === 'PAID') {|if (false) {|" \
  "if (false) {"

printf '\n%-24s %-38s %s\n' "BREAK" "EXPECTED FAILURE NAMES" "RESULT"
printf '%.0s-' {1..110}; printf '\n'
for row in "${rows[@]}"; do
  IFS='|' read -r a b c d <<<"$row"
  printf '%-24s %-38s %s\n' "$a" "$b" "$d"
  printf '    %s\n' "$c"
done

if [ $fail -ne 0 ]; then
  echo
  echo "One or more breaks did not produce the failure predicted for them."
  exit 1
fi
echo
echo "All three breaks failed with the message predicted for them."
