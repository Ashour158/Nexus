#!/usr/bin/env node
// Run only on a disposable Nexus stack. This registers a synthetic workspace
// and leaves its records for diagnosis. The cold-start gate drops its volumes.
// NEXUS_DEAL_SMOKE_DISPOSABLE=1 node scripts/ci/deal-created-timeline-smoke.mjs
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const auth = process.env.NEXUS_DEAL_SMOKE_AUTH_URL ?? 'http://127.0.0.1:3000';
const crm = process.env.NEXUS_DEAL_SMOKE_CRM_URL ?? 'http://127.0.0.1:3001';
// A provisional smoke budget, not a measured cold-stack latency target. The
// gate starts this probe after the full stack is healthy. On that stack the
// relay defaults to a 5 s poll and 100 rows per batch (outbox-relay/src/config.ts).
// KafkaJS uses a 30 s consumer session timeout (packages/kafka/src/index.ts),
// but that does not bound joining, rebalancing, or time spent behind backlog.
// 60 s gives 12 nominal relay intervals plus time for a confirming read, while
// still making a missing projection fail promptly. Revisit using a live run's
// measured delivery time, not the loopback fixture. CRM health alone does not
// prove this consumer is receiving events (crm-service/src/server.ts).
const DEFAULT_PROJECTION_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const timeoutMs = Number(process.env.NEXUS_DEAL_SMOKE_TIMEOUT_MS ?? DEFAULT_PROJECTION_TIMEOUT_MS);
const pollMs = Number(process.env.NEXUS_DEAL_SMOKE_POLL_MS ?? DEFAULT_POLL_INTERVAL_MS);
let token;

async function call(base, method, path, expected, payload, requestMs = 10_000) {
  let response;
  let body;
  try {
    const signal = AbortSignal.timeout(requestMs);
    response = await fetch(new URL(`/api/v1${path}`, base), {
      method,
      redirect: 'error',
      signal,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      body: payload && JSON.stringify(payload),
    });
    body = await response.json().catch((error) => {
      if (signal.aborted) throw error;
      return undefined;
    });
  } catch (error) {
    throw new Error(`${method} ${path} did not complete (${error.name})`, { cause: error });
  }
  if (response.status !== expected || body?.success !== true || !body.data) {
    // Do not log response bodies: auth/register may return credentials.
    throw new Error(`${method} ${path}: expected ${expected} with success data, got HTTP ${response.status}`);
  }
  return body.data;
}

function id(value, description) {
  if (typeof value !== 'string' || !/^c[a-z0-9]{8,}$/i.test(value)) {
    throw new Error(`${description} did not return a valid ID`);
  }
  return value;
}

async function smoke() {
  if (process.env.NEXUS_DEAL_SMOKE_DISPOSABLE !== '1') {
    throw new Error('refusing to create fixtures: use NEXUS_DEAL_SMOKE_DISPOSABLE=1 only on a disposable stack');
  }
  for (const base of [auth, crm]) {
    const url = new URL(base);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
      throw new Error('auth and CRM URLs must be direct loopback HTTP endpoints');
    }
  }
  if (![timeoutMs, pollMs].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 300_000)) {
    throw new Error('timeout and poll interval must be integers from 1 to 300000 ms');
  }

  const name = `deal-timeline-smoke-${randomBytes(8).toString('hex')}`;
  const { accessToken } = await call(auth, 'POST', '/auth/register', 201, {
    companyName: name,
    email: `${name}@smoke.invalid`,
    password: `Smoke-1!${randomBytes(24).toString('hex')}`,
    firstName: 'Timeline',
    lastName: 'Smoke',
  });
  if (typeof accessToken !== 'string') throw new Error('registration returned no access token');
  token = accessToken;
  // These claims are only used to name the owner. CRM verifies the token itself.
  const ownerId = id(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url')).sub, 'signup owner');
  const account = await call(crm, 'POST', '/accounts', 201, { name, ownerId });
  const pipeline = await call(crm, 'POST', '/pipelines', 201, {
    name,
    stages: [{ name: 'Qualification', order: 0 }],
  });
  const deal = await call(crm, 'POST', '/deals', 201, {
    name,
    ownerId,
    accountId: id(account.id, 'account create'),
    pipelineId: id(pipeline.id, 'pipeline create'),
    stageId: id(pipeline.stages?.[0]?.id, 'stage create'),
  });
  const dealId = id(deal.id, 'deal create');
  const expectedSubject = `Deal created: ${name}`;
  const path = `/timeline?entityType=DEAL&entityId=${dealId}&limit=100`;
  const started = performance.now();
  const deadline = started + timeoutMs;
  let polls = 0;
  let last = 'no timeline response';
  let seenOnce = false;
  let firstSeenMs;
  for (let left = deadline - performance.now(); left > 0; left = deadline - performance.now()) {
    polls += 1;
    let timeline;
    try {
      timeline = await call(crm, 'GET', path, 200, undefined, Math.max(1, Math.min(10_000, Math.ceil(left))));
    } catch (error) {
      if (left <= 10_000 && error.cause?.name === 'TimeoutError') break;
      throw error;
    }
    if (!Array.isArray(timeline.items) || timeline.total !== timeline.items.length) {
      throw new Error(`deal ${dealId}: timeline is malformed or did not fit entirely on the first page`);
    }
    const entries = timeline.items.filter(({ data }) =>
      data?.customFields?.sourceEventType === 'deal.created' ||
      /^Deal created(?::|$)/.test(data?.subject ?? '')
    );
    last = `${entries.length} creation entries in ${timeline.total} timeline items`;
    if (entries.length > 1) throw new Error(`deal ${dealId}: expected exactly one "Deal created" entry, found ${entries.length}`);
    const entry = entries[0];
    if (entry && (entry.kind !== 'activity' || entry.data.dealId !== dealId || entry.data.subject !== expectedSubject)) {
      throw new Error(`deal ${dealId}: creation entry has the wrong kind, deal ID, or subject`);
    }
    // Require a second read so a late duplicate has a chance to appear. This
    // does not claim that every possible later redelivery has been tested.
    if (entry) firstSeenMs ??= Math.round(performance.now() - started);
    if (entry && seenOnce && performance.now() <= deadline) {
      console.log(`Deal timeline smoke passed: ${dealId} has exactly one "Deal created" entry on two consecutive reads (${polls} polls; first seen after ${firstSeenMs}ms, confirmed after ${Math.round(performance.now() - started)}ms)`);
      return;
    }
    seenOnce = Boolean(entry);
    const remaining = deadline - performance.now();
    if (remaining > 0) await sleep(Math.min(pollMs, remaining));
  }
  throw new Error(`deal ${dealId}: timed out after ${timeoutMs}ms waiting for exactly one "Deal created" entry on two consecutive reads (${polls} polls; last read: ${last})`);
}

try {
  await smoke();
} catch (error) {
  console.error(`Deal timeline smoke failed: ${error.message}`);
  process.exitCode = 1;
}
