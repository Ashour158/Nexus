# CI/CD

This repo is a pnpm + Turborepo monorepo (Node 20, pnpm 9). All CI/CD lives in
`.github/workflows/`. Gate commands are the repo's real scripts — the workflows
call `pnpm <script>`, which fans out through Turbo across every workspace
(`apps/*`, `services/*`, `packages/*`).

## Workflows at a glance

| Workflow | File | Trigger | Purpose |
| --- | --- | --- | --- |
| **CI** | `ci.yml` | push to `main`/`develop`/`fix/local-boot`, PR to `main`/`develop` | Quality gates + build, plus image build & security/load scans on `main`. |
| **Deploy to Production** | `deploy.yml` | `workflow_dispatch` | Thin wrapper: SSHes to the host and runs `scripts/prod/deploy.sh`, the same one-command deploy an operator runs by hand. |
| **Deploy to Staging** | `deploy-staging.yml` | `workflow_run` after CI on `main` | Auto SSH deploy to staging once CI passes. |
| **Deploy via ArgoCD** | `deploy-argocd.yml` | `workflow_dispatch` | GitOps path: bump image tags + `argocd app sync`. |

There is no `cd.yml`. It was described here for a while but never existed; the
build-and-push work it described lives in `ci.yml`'s `docker` job (images are
built and pushed on pushes to `main`), and the deploy step is `deploy.yml` or the
operator command below.

**The production deploy does not require GitHub Actions at all.** The primary
path is one command on the host, documented in
[runbooks/PRODUCTION_DEPLOY.md](./runbooks/PRODUCTION_DEPLOY.md):

```sh
cd $NEXUS_DIR && sudo scripts/prod/deploy.sh
```

That path needs no repository secrets. The `deploy.yml` workflow needs
`SSH_HOST`/`SSH_USER`/`SSH_KEY` and is a green no-op without them.

The image build matrix deliberately excludes `graphql-gateway` and
`router-coprocessor`: their builds fail, no client code calls them, and they are
profile-gated as `legacy` in `docker-compose.prod.yml`.

## CI (`ci.yml`)

Runs on pull requests and pushes. All jobs use `actions/setup-node@v4` with the
`pnpm` cache and `pnpm install --frozen-lockfile`.

Real gate commands (do not rename — these are the repo's actual scripts):

| Job | Command | What it resolves to |
| --- | --- | --- |
| `quality` | `pnpm lint` + `pnpm typecheck` | `turbo lint` / `turbo typecheck` across the workspace |
| `test` | `pnpm test` | `vitest run --workspace vitest.workspace.ts` |
| `build` | `pnpm build` | `turbo build` (packages → services → web) |

Extra `main`-only jobs already present: `docker` (build+push images to GHCR),
`security-scan` (Trivy → GitHub Security tab), `smoke-test-staging` (registry
manifest check). Any failing job fails the run.

**There is no load test in CI.** There was a `load-test` job running
`tests/load/api-load-test.js` on every push to `main`. It never tested anything:
the script's `BASE_URL` defaults to `http://localhost:8000` and no step in the job
started a stack there, so `setup()` authenticated zero users, every request went
out with an undefined bearer token, every request was refused, and the job was
killed by its own fifteen-minute cap before it could report a threshold. The
script's stages are fifty minutes, so the cap also meant it could never finish.
The job is removed rather than re-capped; the script stays in the repository for
a real load test to reuse. A real one needs a target (a `BASE_URL` pointing at a
deployed stack), a runner that can generate the load, and a schedule rather than
every push.

**Database service:** `test` starts Postgres/Redis/Kafka service containers and
runs `pnpm db:migrate` first. The current unit tests mock Prisma or test pure
logic (e.g. `auth-service` tests note they run "without requiring a live
database"), so the DB is not strictly required today — but it is kept so the
suite keeps working when integration tests that need `DATABASE_URL` are added.

## CD (`cd.yml`)

A single self-contained pipeline: **preflight → build-push → deploy**.

- **preflight** — checks that `SSH_HOST`, `SSH_USER`, `SSH_KEY` are all set.
  If any is missing it emits a warning, sets `configured=false`, and the
  downstream jobs are skipped. The workflow still finishes green — a safe no-op
  on forks or unconfigured repos.
- **build-push** — matrix build of every service + web image, pushed as
  `${REGISTRY}/${GHCR_OWNER}/nexus-<name>:<tag>` (tag = input `image_tag` or the
  commit SHA, plus `latest`). Tags line up with `docker-compose.prod.yml`.
- **deploy** — SSH to the host, optional registry login, `docker compose -f
  docker-compose.prod.yml pull`, `prisma migrate deploy` (via
  `scripts/migrate-all.sh`, skippable), `up -d --wait`, prune, then a
  health-check smoke test with rollback via `scripts/rollback.sh`.

Trigger it manually (Actions → *CD — Build & Deploy* → Run workflow) or by
pushing to the dedicated `production` branch. It deliberately does **not** run on
`main`, so it never collides with `ci.yml`'s image build or the staging
auto-deploy.

## Required GitHub secrets / vars

Needed only by the Actions deploy path. The operator path needs none of them.

Set these in **Settings → Secrets and variables → Actions**. Only the first
three are required; the rest have defaults. `GHCR_OWNER` is a repo **variable**;
everything else is a **secret**.

| Name | Kind | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `SSH_HOST` | secret | ✅ | — | Host hostname/IP to deploy to. |
| `SSH_USER` | secret | ✅ | — | SSH username on the host. |
| `SSH_KEY` | secret | ✅ | — | Private SSH key (PEM) for `SSH_USER`. |
| `SSH_PORT` | secret | — | `22` | SSH port. |
| `REGISTRY` | secret | — | `ghcr.io` | Container registry host. |
| `REGISTRY_USER` | secret | — | `github.actor` | Registry username. |
| `REGISTRY_TOKEN` | secret | — | `GITHUB_TOKEN` | Registry push token (GHCR works with the built-in `GITHUB_TOKEN`). |
| `GHCR_OWNER` | not read | — | derived from `repository_owner` | **No workflow reads this.** A deploy reads it from the host's runtime dotenv (`/etc/nexus/prod.env`), where `scripts/prod/secrets-init.sh` writes it from the clone's git remote; every image reference in `docker-compose.prod.yml` is built from it. The Actions image jobs derive their namespace from `github.repository_owner` (lowercased) instead. If you set it in both places they must be the same value; the host dotenv is what a deploy uses. |
| `DEPLOY_PATH` | secret | — | `$NEXUS_DIR` | Compose project path on the host. |
| `APP_URL` | secret | — | (blank) | Public URL used for the deployment status link. |

The pre-existing `deploy.yml` / `deploy-staging.yml` use their own secret names
(kept as-is so nothing breaks): `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`,
`DEPLOY_PORT`, `APP_URL`, `SLACK_WEBHOOK_URL` (prod/manual) and `STAGING_HOST`,
`STAGING_USER`, `STAGING_SSH_KEY`, `STAGING_SSH_PORT` (staging).
`deploy-argocd.yml` additionally needs `ARGOCD_SERVER`, `ARGOCD_AUTH_TOKEN`.
`ci.yml`'s optional scans use `CI_JWT_SECRET`, `PROMETHEUS_REMOTE_WRITE_URL`,
`PROMETHEUS_USERNAME`, `PROMETHEUS_PASSWORD`.

## How the deploy stays safe without secrets

`cd.yml`'s `preflight` job gates `build-push` and `deploy` behind
`configured == 'true'`. With no `SSH_*` secrets the two heavy jobs are skipped
and the run is a green no-op — CD never builds images it can't ship and never
fails a repo that hasn't been wired up. The existing `deploy.yml`/
`deploy-staging.yml` also reference secrets only (never hardcoded); with none
set the SSH step simply can't connect. Image tags are validated against
`[!A-Za-z0-9._-]` before use to prevent injection.

**The image tag is a full 40-character lowercase commit sha, not a short one.**
CI tags every image with `${{ github.sha }}`, and nothing else is in the registry
under that tag, so `IMAGE_TAG` (or `--tag`) must be the whole sha: `723ec7f3a2d638858076b0c14f1d7ef5d5d34ada`,
not `723ec7f`. The character check above only rejects unsafe characters, so a
short sha passes it and then 404s on every image; that pull failure reads as "CI
has not built this commit" or "the host is not logged in", and the mistake is
the tag. `scripts/prod/preflight.sh` refuses any tag that is not a full sha and
says so by name.

## Branch → environment mapping

| Branch / action | Environment | Path |
| --- | --- | --- |
| PR to `main`/`develop` | none (gates only) | `ci.yml` |
| push `fix/local-boot` (working branch) | none (gates only) | `ci.yml` |
| push `main` | staging (auto) | `ci.yml` builds → `deploy-staging.yml` deploys |
| `production` branch push or manual dispatch | production | `cd.yml` (build+deploy) or `deploy.yml` (deploy only) |

## Adding a staging environment

Staging already exists via `deploy-staging.yml`. To run **staging through
`cd.yml`** as well:

1. **Second set of secrets.** In GitHub, create an environment named `staging`
   (Settings → Environments) and give it staging-scoped `SSH_HOST`, `SSH_USER`,
   `SSH_KEY`, `DEPLOY_PATH`, `APP_URL`. `cd.yml` already binds
   `environment: ${{ inputs.environment }}`, so running the workflow with
   `environment: staging` picks up that environment's secrets automatically.
2. **A `staging` compose profile.** Add a `staging` profile to the compose
   stack — e.g. a `docker-compose.staging.yml` overlay (smaller replica counts,
   staging hostnames, `IMAGE_TAG` still from CI). Point the deploy step at it by
   making the compose file a variable, e.g. set
   `COMPOSE_FILE=docker-compose.staging.yml` for the staging environment and use
   `docker compose -f "$COMPOSE_FILE" ...` in the SSH script. Alternatively use
   Docker Compose profiles (`--profile staging`) inside `docker-compose.prod.yml`.
3. **Branch mapping (optional).** Add a long-lived `staging` branch to `cd.yml`'s
   `push:` list and select the environment from the branch (e.g. `staging`
   branch → `staging` env, `production` branch → `production` env) so pushes
   promote automatically.
