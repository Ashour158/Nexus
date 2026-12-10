# Environments and metadata promotion

Metadata (custom fields, validation rules, page layouts, layout rules) is never
edited in production directly. It is staged in a non-production environment,
promoted as a reviewed diff, approved by someone other than the requester, and
applied in one transaction. Every step leaves a row, so the question "what
changed, who approved it, when" is a query, not an archaeology exercise.

## Environment model

Environments live on the metadata layer, one set per tenant:

| Environment  | kind           | Notes                                              |
| ------------ | -------------- | -------------------------------------------------- |
| `production` | `production`   | The only environment whose metadata is live.        |
| `sandbox`    | `non_production` | Default staging target. More can be added per tenant. |

`GET /api/v1/environments` creates the two rows on first call for the calling
tenant (`ensureEnvironments`), so onboarding a tenant needs no migration step.
The rows are metadata only: they do not create databases or containers. A tenant
that wants a real isolated sandbox database points that environment at one later;
promotion logic does not depend on it.

## The promotion path

```
stage a change        POST /environments/:env/changes        (production refused here)
request a promotion   POST /promotions                       (diff computed and stored)
review                GET  /promotions/:id/diff              (reviewed diff + live re-diff)
approve               POST /promotions/:id/approve           (requester cannot approve)
reject                POST /promotions/:id/reject            (reason required)
apply                 POST /promotions/:id/apply             (refused unless approved)
revert                POST /promotions/:id/revert            (undoes an applied promotion)
discard               POST /environments/:env/changes/discard (throws staged work away)
```

Each row records who did what:

| Step      | Fields on the promotion                          |
| --------- | ------------------------------------------------ |
| requested | `requestedBy`, `requestedAt`                     |
| approved  | `approvedBy`, `approvedAt`                       |
| rejected  | `rejectedBy`, `rejectedAt`, `rejectionReason`    |
| applied   | `appliedBy`, `appliedAt`                         |
| reverted  | `revertedBy`, `revertedAt`                       |

`MetadataChange` keeps `before`/`after` payloads, the object's natural key
(`objectKey`), `baseHash` (what production held when the change was staged), and
its `status` (`pending` → `promoted` → `reverted`, or `discarded`).

## The diff

A promotion's `diff` is an array of entries, one per object:

```json
{
  "objectType": "customField",
  "objectKey": "contact.loyaltyTier",
  "operation": "update",
  "existsInProduction": true,
  "changesObject": true,
  "noop": false,
  "fields": [{ "field": "name", "from": "Loyalty tier", "to": "Loyalty tier (renamed)" }]
}
```

Objects are addressed by natural key, never by row id: sandbox and production are
different rows, so an id from one means nothing in the other.

| Object type      | Model                  | Natural key                    |
| ---------------- | ---------------------- | ------------------------------ |
| `customField`    | `CustomFieldDefinition`| tenant + `entityType` + `apiKey` |
| `validationRule` | `ValidationRule`       | tenant + `objectType` + `name`  |
| `pageLayout`     | `PageLayout`           | tenant + `module` + `name`      |
| `layoutRule`     | `LayoutRule`           | tenant + `layoutId` + `name`    |

An `update` speaks only for the fields its payload carries: a field the sandbox
payload does not mention is left alone, not treated as cleared.

## Refusals, by design

- **Staging a change in production** — refused. Production metadata moves only
  through a reviewed promotion.
- **Applying without approval** — refused (`only an approved promotion can be applied`).
- **Self-approval** — refused (`requester cannot approve their own promotion`).
- **Drift** — if production changed since the diff was reviewed, the apply is
  refused and the reviewer re-diffs (`GET /promotions/:id/diff` shows both the
  reviewed diff and the current one). Nothing is overwritten silently.
- **Empty promotion** — a promotion whose every entry is a no-op is refused.

## Promote-back and discard

`revert` walks the applied changes newest-first: a `create` is deleted, an
`update` is written back to its recorded `before`, a `delete` is recreated from
`before`. `discard` marks unpromoted staged changes as `discarded`; it never
touches production and refuses the production environment.

## Proving it works

The service tests run against a real Postgres and are the proof for this
behaviour:

```bash
export METADATA_DATABASE_URL=postgresql://.../nexus_metadata
pnpm --filter @nexus/metadata-service exec vitest run src/services/promotion.service.test.ts
```

They cover: a sandbox custom field promoted and read back in production; an
unapproved apply refused; self-approval refused; the diff naming exactly the
objects that move; drift refused after review; revert restoring the previous
state; discard clearing pending changes. Without `METADATA_DATABASE_URL` the
suite skips rather than pretending to pass.

The migration that backs this is
`services/metadata-service/prisma/migrations/20261211000000_environments_and_promotion/`.
