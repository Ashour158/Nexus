# Secrets Management — Runbook

The one remaining Phase-1 hardening item that needs **your decision + credentials**. This documents
the current state, the risk, and the concrete migration to an encrypted/vaulted model.

## Two ways to get a deployable host

1. **Generated dotenv (fastest, no extra tooling).**
   `sudo scripts/prod/secrets-init.sh --domain crm.example.com` writes
   `/etc/nexus/prod.env` with fresh `openssl rand` values, mode 0600, outside the
   repository. Nothing secret is printed. This is the path to use when there is
   no SOPS bundle yet.
2. **SOPS + age (recoverable, recommended once you have five minutes).**
   `scripts/sops-encrypt.sh` turns a filled `secrets/prod.env` into the committed
   `secrets/prod.env.sops.env`; `scripts/sops-decrypt.sh` turns it back into
   `/etc/nexus/prod.env` on a host that holds the age private key. This is what
   lets you rebuild a lost host.

Both end at the same place: a runtime dotenv outside the repo that
`scripts/prod/deploy.sh` reads. What the host needs for each is in
[runbooks/PRODUCTION_DEPLOY.md](./runbooks/PRODUCTION_DEPLOY.md) section 1.

## Current state (and why it's a risk)
- Secrets live in a plaintext `.env` on the host (`$NEXUS_DIR/.env`) plus a `secrets/` dir.
- The deploy flow does `git fetch && git reset --hard`. A `.env` that is **tracked** would be
  clobbered by the reset; an **untracked** `.env` survives but is undocumented and un-versioned.
- There is no rotation story and no audit of who can read them.
- **Incident precedent:** a `git reset --hard` has clobbered host secrets before — that is exactly
  the failure this fixes.

## Target: encrypted-at-rest secrets, decrypted only at deploy
Pick one. **SOPS + age** is the lowest-friction for a git-based host deploy; a managed vault is
better if you're already on a cloud that offers one.

### Option A — SOPS + age (recommended for this setup)
1. Install `sops` + `age` locally and on the host.
2. Generate an age keypair; keep the **private** key off git (host `/root/.config/sops/age/keys.txt`,
   and as a GitHub secret `SOPS_AGE_KEY` for CI). Commit the **public** key.
3. Create `secrets/prod.env.sops.yaml` (and `secrets/staging.env.sops.yaml`) — SOPS-encrypt the real
   values. These encrypted files ARE safe to commit; only holders of the age key can decrypt.
4. Deploy step decrypts to a runtime `.env` that is never committed:
   `sops -d secrets/prod.env.sops.yaml > .env` (add `.env` to `.gitignore` — verify it's not tracked
   so `git reset --hard` can't touch it).
5. Rotate by re-encrypting; `git log` on the `.sops.yaml` gives you an audit trail of *when* secrets
   changed (values stay encrypted).

### Option B — Managed vault (DO Secrets / AWS Secrets Manager / HashiCorp Vault)
1. Store each secret in the vault; grant the deploy identity read access.
2. Deploy step fetches secrets into the runtime environment (never written to a committed file).
3. Rotation + access audit are handled by the vault.

## Migration steps (either option)
1. Inventory current secrets: `JWT_SECRET`, `POSTGRES_PASSWORD`, `REDIS_PASSWORD`,
   `INTERNAL_SERVICE_TOKEN`, any provider API keys, `SOPS_AGE_KEY`/vault creds.
2. Move them into the chosen store; produce the encrypted file or vault entries.
3. **Ensure `.env` is gitignored and untracked** (`git rm --cached .env` if it was ever tracked) so
   the deploy `git reset` can never clobber the runtime env again.
4. Update the deploy scripts / `cd.yml` to materialize `.env` from the store at deploy time
   (decrypt or fetch), before `docker compose up`.
5. Rotate every secret once during the cutover (assume the plaintext ones are compromised).
6. Verify a full deploy + smoke test reads the new secrets.

## Guardrails to keep
- `.env` and `secrets/*.env` (plaintext) stay in `.gitignore`; only `*.sops.*` / references are
  committed.
- CI `cd.yml` already references secrets via `${{ secrets.* }}` — never hardcode.
- Least privilege: the deploy identity can read secrets; developers cannot read prod secrets directly.

## Rotating `INTERNAL_SERVICE_TOKEN`

This runbook exists because the token has never been rotated and the decision on when to rotate
it is a launch-timing call, not a technical one. The steps below are what that call commits you
to. Measured on main at 93a0959.

### What the secret is

- 191 non-test occurrences, 78 read sites across 69 files. 18 services each wrote their own local
  `verifyServiceToken` helper instead of sharing one.
- One runtime source: `/etc/nexus/prod.env` (or the SOPS bundle decrypted to it), read by
  `scripts/prod/deploy.sh` and interpolated into `docker-compose.yml` as
  `${INTERNAL_SERVICE_TOKEN}` for every service. `BLUEPRINT_SERVICE_TOKEN` is fed from the same
  variable and needs nothing separate.
- Not baked into any image (no Dockerfile references it), not in any database row, not in any
  `infrastructure/k8s` manifest, and not in git in the clear.
- Two copies a redeploy does not touch: the SOPS bundle (`secrets/prod.env.sops.env`) and any
  second host-local `.env`. The SOPS bundle has to be re-encrypted or the next deploy restores
  the old value.
- Seven modules capture the value at import time (`planning-service` org-subtree/currency/
  forecast-hierarchy, `analytics-service` rates, `crm-service` territory-client/currency/
  cadence-client). A running process cannot pick up a new value: a restart is mandatory.

### There is no zero-downtime path today

Nothing accepts two tokens. Every check compares one string to `process.env.INTERNAL_SERVICE_TOKEN`
(`packages/service-utils/src/server.ts:90` and the 18 local helpers), so a rotation is a flag day:
from the first recreated service to the last, calls between a new-token caller and an old-token
callee get 401, in both directions.

Making it two deploys instead of a flag day requires consolidating those 18 helpers into one
shared verifier that accepts a current and a previous token. That is the prerequisite for any
rotation story and it is not built yet.

### Flag day, step by step

1. Generate: `openssl rand -base64 48`.
2. Replace `INTERNAL_SERVICE_TOKEN` in `/etc/nexus/prod.env`. On the SOPS path, re-encrypt
   `secrets/prod.env.sops.env` and decrypt it to the runtime file first, or step 4's deploy
   restores the old value.
3. Run `scripts/prod/preflight.sh`: it refuses placeholder values, so a typo stops here rather
   than at the first 401.
4. Recreate everything: `docker compose up -d --wait --wait-timeout 600`. This is the outage.
   Compose recreates in dependency order, not atomically.
5. Verify: smoke test, plus five minutes of service logs grepped for 401s on `/internal/` paths.

Wall clock for step 4 depends on the host and on images being present; measure it on the host
before scheduling the night rather than trusting a figure from a document.

### Known and not fixed

- The comparison in `server.ts:90` is plain string equality, not timing-safe. It becomes one fix
  when the checks are consolidated into a shared helper.
- There is no audit of who can read the token. Least privilege for the deploy identity is the
  only control today.
