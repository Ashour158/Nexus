# Approving a CRM and Desk connection

Existing deployed grants continue to work. Issuing a new grant or rotating either secret requires independent approval by both tenant super administrators. Each sees and approves the full proposed mapping. Never transfer a signing key between owners. Keep source inventories, approvals, the authority directory and the generated grants outside source control. Treat them as sensitive even when they contain no secrets.

## Establish independent trust

1. On separate secured machines, each approver provisions an Ed25519 key through their normal credential process. For a temporary test use `openssl genpkey -algorithm ED25519 -out owner.pem` and `openssl pkey -in owner.pem -pubout -out owner.pub` inside separate private directories. The CLI expects a readable private PEM. Use restrictive filesystem permissions or Windows ACLs and encrypted storage. Only transfer the public PEM.
2. A release operator verifies human identity, public-key fingerprints and tenant super-admin membership through independent channels. Neither approver controls the issuer. On the operator host set `NEXUS_DESK_AUTHORITY_ROOT` in the protected release configuration. Only the issuer may append to its pre-created `epochs` directory. Back up the ledger with rollback protection. The issuer reads `roster.json` there. An independent administrator controls that file. Do not load or accept the root, keys or roster from uploaded proposals.
3. Prepare the roster from current paid seat assignments, approved peer origins, terms and identity checks. Each tenant needs a separate entry. `principalId` is the same for the same human across organizations. `activeActors` lists all allocated integration seats, even those outside the current proposal. The proposal must expire by the earlier of the two policy expiry times and no later than 30 days from issuance.

Example structure with placeholders only

```json
{
  "routes": [{
    "pairId":"pair", "epoch":1, "enabled":true,
    "crmTenantId":"one", "deskTenantId":"two",
    "identities":[{
      "accountId":"a", "requesterId":"person", "requesterEmail":"user@example.test",
      "reviewRef":"review1", "active":true, "sharedMailbox":false
    }]
  }],
  "tenants":[
    {
      "side":"crm", "tenantId":"one", "origin":"https://crm.example.test",
      "entitled":true, "validUntil":"REPLACE_WITH_UTC", "terms":"v2",
      "seats":1, "activeActors":["crm-user"],
      "admins":[{"actorId":"owner0","principalId":"human0","role":"SUPER_ADMIN","active":true,"publicKey":"REPLACE_WITH_PUBLIC_PEM"}]
    },
    {
      "side":"desk", "tenantId":"two", "origin":"https://desk.example.test",
      "entitled":true, "validUntil":"REPLACE_WITH_UTC", "terms":"v3",
      "seats":1, "activeActors":["agent"],
      "admins":[{"actorId":"owner1","principalId":"human1","role":"SUPER_ADMIN","active":true,"publicKey":"REPLACE_WITH_PUBLIC_PEM"}]
    }
  ]
}
```

Each multi-contact identity also needs its exact `contactId`. Equipment links need `customerId` on each identity and an approved `assetOrigin` on the route. Hold shared mail, former users, duplicate requesters and missing identity evidence for manual resolution. Preserve the native case. Never invent an email. A transfer, split or merge requires a steward to verify the new tuples and reconcile case history. Keep the old mappings in protected history and authorize only the reviewed current ones.

## Issue and rotate

Use the inventory from [the pairing test](../../scripts/qa/desk-pair.test.mjs) with `crmTerms` and `deskTerms` matching the two roster entries. Retain both approval references. Keep the order of JSON properties consistent across reviewed copies. On each owner's own machine execute only their respective command for each reviewed pair.

```sh
node scripts/qa/desk-approve.mjs inventory.json pair crm owner0 owner.pem crm.approval
node scripts/qa/desk-approve.mjs inventory.json pair desk owner1 owner.pem desk.approval
```

The release operator validates the private inventory, then issues it within 15 minutes of both signatures. Include two detached approval paths per pair. Use a fresh private destination.

```sh
node scripts/qa/desk-pair.mjs inventory.json
node scripts/qa/desk-pair.mjs inventory.json fresh-bundle crm.approval desk.approval
```

Publish only after successful exit and an `issued.json` receipt. Protect the emitted grant files as credentials. Each ledger reservation is exclusive. An interrupted run can consume an epoch without producing a usable bundle. Keep that reservation and advance the epoch after investigation. Never restore an old grant by deleting the ledger.

For rotation first disconnect both ticket and equipment channels, drain pending work and reconcile using the [pilot guide](desk-pilot.md). Increment the epoch on the roster route and proposal. Put the same new `reconciliationRef` in both. Copy the previous receipt's `digest` to the proposal's `previousDigest`. Both owners sign again. When adopting a pre-ledger installation, independently verify the old inventory and seed its last reviewed epoch receipt under `epochs/<SHA256 of JSON.stringify(pairId)>-<epoch>.json` with pairId, epoch and the lowercase SHA256 digest of JSON.stringify(previous proposal). Do not issue a fresh epoch 1 over an existing deployment.

Offline approval controls issuance. The runtime trusts the injected configuration and checks roles, access, expiry and unlink receipts. Revoke grants and invalidate sessions promptly on changes to seats, plan, identity or administrator authority. Keep direct configuration and roster writes restricted to prevent bypass. This procedure does not replace an independent production sign-off.

## Repeat the campaign consent handoff

Use three disposable local PostgreSQL databases with the respective Prisma schemas and generated clients. Set CRM_DATABASE_URL, CAMPAIGN_DATABASE_URL and COMM_DATABASE_URL to their separate test databases. Only 127.0.0.1 and names starting with qa_ or the dedicated desk_test are accepted. Keep all three service processes stopped for these databases. Run the following from the repository root.

```sh
pnpm exec tsx services/comm-service/scripts/consent-acceptance.ts
```

The rehearsal queues three synthetic contacts through the real campaign service, then withdraws CRM consent for one and handles an unsubscribe for another. The delivery worker uses actual loopback CRM and campaign HTTP routes. Only the allowed recipient should reach the in-memory delivery sink. Replaying the intents and receipts must leave one sent event, two suppressed events and exactly three contacts and three memberships. The script invokes the production consumer handlers with stored outbox messages and cleans up its tenant. It does not connect to Kafka or an email provider. Run the simultaneous ticket event and service notification scenario separately.
