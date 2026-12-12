#!/usr/bin/env bash
# Bring a fresh clone of this repository to a runnable test suite.
#
# A plain `pnpm install` is not enough, and the missing steps fail in ways that
# look like broken tests rather than a broken checkout:
#   1. The Prisma clients are generated per service by `turbo db:generate`.
#      Run it with --concurrency=1: the default fans out one generator per
#      service at once and the machine OOM-kills them.
#   2. The workspace packages have no dist until they are built, so a suite that
#      imports @nexus/security or @nexus/service-utils cannot resolve the entry
#      point and fails to collect.
#
# Run from the repo root: bash scripts/bootstrap-dev.sh
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== node $(node -v 2>/dev/null || echo MISSING), pnpm $(pnpm -v 2>/dev/null || echo MISSING)"
command -v node >/dev/null || { echo "FAIL: node is not installed (need 20+)"; exit 1; }
command -v pnpm >/dev/null || { echo "FAIL: pnpm is not installed (need 9+, corepack enable pnpm)"; exit 1; }

echo "== install"
pnpm install --frozen-lockfile

echo "== generate Prisma clients, one at a time (the parallel default is OOM-killed)"
npx turbo db:generate --concurrency=1

echo "== build the workspace packages the suites import"
# Packages only. A full `turbo build` also runs `next build` for apps/web, which
# needs more memory than a small machine or CI runner has: in a 4 GB sandbox it
# is OOM-killed (exit 137) and takes the whole build down with it. The suites
# need the packages' dist, not the web bundle.
npx turbo build --filter='./packages/*'

echo "== local env file"
if [ ! -f .env ]; then
  cp .env.example .env
  echo "created .env from .env.example (local development values, not secrets)"
else
  echo ".env already exists, left alone"
fi

echo "== environment the suites need"
# vitest does not read .env, so it has to be exported. Sourcing it with '. ./.env'
# does not work in this repo: .env.example has MFA_ISSUER=NEXUS CRM, an unquoted
# value with a space, so the shell tries to run "CRM" as a command and stops
# loading the rest of the file.
echo "vitest does not read .env. Export it in the shell that runs the tests:"
echo "    while IFS='=' read -r k v; do case \"\$k\" in ''|\\#*) continue;; esac; export \"\$k=\$v\"; done < .env"
echo "  (not '. ./.env': MFA_ISSUER=NEXUS CRM in .env.example is unquoted and has a space)"
if [ -z "${JWT_SECRET:-}" ]; then
  echo "NOTE: JWT_SECRET is not exported. services/auth-service suites fail to collect with"
  echo "NOTE: 'MFA_ENCRYPTION_KEY or JWT_SECRET must be at least 32 characters'."
  echo "NOTE: .env.example has a 32+ character development value."
fi
if [ -z "${DATABASE_URL:-}" ] && [ -z "${AUTH_DATABASE_URL:-}" ]; then
  echo "NOTE: no database URLs are exported. Suites that use Postgres (RLS, *.integration,"
  echo "NOTE: test:live) will fail to collect until one is running; .env.example points at"
  echo "NOTE: localhost:5432. The unit suites do not need it."
fi

if [ "${1:-}" = "test" ]; then
  echo "== running the suite with .env exported"
  while IFS='=' read -r k v; do case "$k" in ''|\#*) continue;; esac; export "$k=$v"; done < .env
  pnpm test
else
  echo "== done. Run the suite with: bash scripts/bootstrap-dev.sh test"
fi
