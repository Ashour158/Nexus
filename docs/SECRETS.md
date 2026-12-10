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
to. Measured on main at 7474e2d.

### What the secret is

- 106 non-test occurrences across 67 files under `services/`, `packages/` and `scripts/`. Every
  comparison goes through one verifier, `packages/service-utils/src/internal-service-token.ts`
  (`verifyInternalServiceToken`); the eighteen per-service helpers are gone. One inline comparison
  survives in comm-service - see Known and not fixed.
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

### The rotation: two values, three deploys

Nothing accepts a flag-day change any more, and a single swap is not safe either. The verifier
accepts the current token and, while it is set, `INTERNAL_SERVICE_TOKEN_PREVIOUS`. A sender always
sends the current one (`currentInternalServiceToken`), never the previous. That asymmetry decides
the order:

1. **Widen, changing no sender.** Set `INTERNAL_SERVICE_TOKEN` to the old value and
   `INTERNAL_SERVICE_TOKEN_PREVIOUS` to the new one, then recreate everything. Every process now
   accepts both and still sends the old one, so nothing can 401.
2. **Swap.** Set `INTERNAL_SERVICE_TOKEN` to the new value and `INTERNAL_SERVICE_TOKEN_PREVIOUS` to
   the old one, then recreate everything. Senders now send the new token and every callee accepts
   both, so nothing can 401 - provided step 1 reached every process.
3. **Close.** Clear `INTERNAL_SERVICE_TOKEN_PREVIOUS`, then recreate. Only the new token is
   accepted, and nothing sends the old one.

**Why not two steps.** Setting current to the new value and previous to the old one in one deploy is
not safe on its own. A service recreated early sends the new token to a callee that has not been
recreated yet, and that callee's process still holds only the old value, so it answers 401. The gap
between the first recreated service and the last is exactly the outage the previous-token slot is
supposed to remove, and it removes it only when the accept side is widened before any sender moves.

### How long the window is, and what it must exceed

The window is the time `INTERNAL_SERVICE_TOKEN_PREVIOUS` stays set. It spans steps 1 to 3, and each
step is a full recreate, so its length is at least two full recreates of the stack. It must exceed
the measured `docker compose up -d --wait` time for the whole stack, plus the time needed to confirm
from logs that no process is still answering with the old configuration. Measure that recreate on
the host before scheduling the night; do not carry a figure out of this document. The floor: the
window does not close until every service has been recreated once in step 1 and once in step 2, and
a log window with no 401s on `/internal/` paths has passed since the last recreate.

**What breaks if the previous token is cleared early.** Every process not restarted since step 2
still holds the old token in its environment and keeps sending it - seven modules capture the value
at import time, and none of them can pick up a new one without a restart. Once the previous slot is
gone, every call from one of those processes is a 401 until it restarts, and there is no in-place
remedy: editing the environment file and reloading changes nothing.

### Step by step

1. Generate: `openssl rand -base64 48`.
2. Widen: in `/etc/nexus/prod.env`, set `INTERNAL_SERVICE_TOKEN` to the **current** value and
   `INTERNAL_SERVICE_TOKEN_PREVIOUS` to the **new** one. On the SOPS path, re-encrypt
   `secrets/prod.env.sops.env` and decrypt it to the runtime file first, or the next deploy
   restores the old values.
3. Run `scripts/prod/preflight.sh`: it refuses placeholder values, so a typo stops here rather
   than at the first 401.
4. Recreate everything: `docker compose up -d --wait --wait-timeout 600`. This is not an outage,
   but it is a restart: an internal call that lands on a process that is down still fails.
5. Swap: set `INTERNAL_SERVICE_TOKEN` to the new value and `INTERNAL_SERVICE_TOKEN_PREVIOUS` to the
   old one, re-encrypt if on the SOPS path, and recreate everything again.
6. Verify: the smoke test, plus five minutes of service logs grepped for 401s on `/internal/` paths.
7. Close: clear `INTERNAL_SERVICE_TOKEN_PREVIOUS`, re-encrypt if on the SOPS path, and recreate.
8. Rotate the copy in the SOPS bundle in the same pass, or the next deploy restores whichever value
   the bundle still holds.

Wall clock for each recreate depends on the host and on images being present; measure it on the host
before scheduling the night rather than trusting a figure from a document.

### Known and not fixed

- `services/comm-service/src/routes/internal-outbox.routes.ts` still compares `x-service-token`
  against `process.env.INTERNAL_SERVICE_TOKEN` itself, on both the email-broadcast and the
  sms-broadcast route (around lines 25-27 and 46-48). It accepts the current token only, so during
  a rotation window those two routes 401 a caller still presenting the previous token - cadence
  broadcast steps fail while every other internal call succeeds. Named here so that a clean log
  everywhere else is not read as a clean log. Moving them onto `verifyInternalServiceToken` is the
  same one-line change this document's step 1-3 rotation assumes.
- There is no audit of who can read the token. Least privilege for the deploy identity is the
  only control today.
