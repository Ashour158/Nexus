# Nexus Field

An Expo app for field reps and approvers. Install the workspace dependencies with pnpm, then set EXPO_PUBLIC_API_URL to the HTTPS origin of the Nexus API gateway and run `pnpm --filter @nexus/mobile start`. Give it an origin without a path. The gateway must route /api/v1/auth, CRM records, activities, notes, attachments and approvals and accept bearer tokens. The browser's cookie-only BFF is not the mobile gateway. There are no embedded service credentials.

Build with a provisioned Android or iOS development client for device QA. Only local development builds can use HTTP loopback, including 10.0.2.2 on the Android emulator. Device builds require a reachable HTTPS server. The package and bundle IDs in app.json are development choices. Confirm signing identities before distribution.

## Workspace setup

Run the mobile commands from the repository root with `pnpm --filter @nexus/mobile`. The package delegates Expo commands to `apps/mobile/native`. Its separate frozen pnpm lockfile keeps Expo and React 19 independent of the web app's React 18 dependencies. The root install sets up both workspaces. If lifecycle scripts were disabled, run `pnpm --dir apps/mobile/native install --frozen-lockfile --ignore-scripts` before building. The native lockfile is included in security scanning. Use the native directory for Expo signing tools and native dependency changes.

## Device acceptance

1. Sign in with a test user, select a workspace and complete MFA if required. Verify access across a token refresh. Confirm a disabled user cannot sync.
2. Search each record type. Open an account, contact or deal, start a field entry and turn on airplane mode. Save a visit or note. Use New field entry on the queue to enter a known record ID while offline.
3. Record a voice note, deny then allow microphone access, and capture a photo. The queue limits each attachment to 750,000 bytes. Reopen the app offline and confirm the entries are present.
4. Switch users and verify the first user's queue is hidden. Return to the original account. Change the linked record on a second client, reconnect, then review the conflict. Confirm each accepted item produces one CRM entry.
5. Queue another entry. Verify foreground resume, manual sync and an OS-scheduled background run on a physical device. Background execution is opportunistic. Review failed or uncertain writes before choosing to create another entry.
6. Open WhatsApp from an eligible international number. Check the intended recipient without sending. With two test users, approve a discount and reject a credit hold, then verify the server-side decisions.

The app keeps the active session in SecureStore. Pending captures and media remain in SQLite and the private app directory after logout, partitioned by workspace and user. Use managed devices with storage protection. The queue sends operation-specific idempotency keys and checkpoints each receipt. Existing CRM endpoints do not guarantee exactly-once writes. After an ambiguous result the queue looks for a matching receipt and requests review if it cannot confirm one.

## Offline prospects and retention

The gateway must support lead and contact search, lead creation and activity completion. Start a field entry from Queue, choose Prospect, enter a name and email and save a visit. Sign-in must have succeeded at least once on this device. With connectivity restored, a matching email requires explicit review. Linking adds a visit without editing the existing person. Multiple ambiguous hits require a CRM review. If no match is visible the client requests a new lead using a stable operation key. Check the resulting lead and one completed visit after restarting offline, then reconnecting on each signed client.

The foreground checks for due work every 30 seconds. Lost connectivity and expired authentication do not consume the retry budget. A definite service rejection may require a manual retry. Verify a full day offline followed by one acknowledged visit. Confirm names and IDs for up to twelve assigned contacts expire after one day and remain isolated across users and workspaces. When a capture syncs or is discarded, the next cleanup removes note contents, local paths and progress. File deletion is retried after interruption. Minimal operation receipts expire at the next queue cleanup after seven days. These are application retention rules, not guarantees about device backups or forensic erasure.

## Checks

Run `pnpm --filter @nexus/mobile test`, `pnpm --filter @nexus/mobile lint` and `pnpm --filter @nexus/mobile typecheck`. The tests use real SQLite through Node 22.22+ and simulated HTTP responses. Metro exports can be checked with `pnpm --filter @nexus/mobile exec expo export --platform all`.
