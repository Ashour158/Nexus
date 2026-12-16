/**
 * The three crm sweeps, one tick each, with the cross-tenant read failing.
 *
 * All three start their tick with `activeTenants(...)`, which is the one deliberate
 * cross-tenant read and therefore the first thing that can fail: a missing table, a
 * lock timeout, a refused connection. The interval callbacks were `void sweep()`, so
 * that rejection was unhandled - and an unhandled rejection is fatal on Node 20, so
 * the service restarted instead of skipping a minute. activities-service did exactly
 * that on the cold start for 01819e5d.
 *
 * These fail while the guard is missing, and pass when a throwing tick is caught,
 * logged, and the next tick still runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRottenDealsPoller } from '../rotten-deals.poller.js';
import { startStaleEnrichmentPoller } from '../stale-enrichment.poller.js';
import { startAiScoringPoller } from '../ai/scoring.poller.js';

const rejections: unknown[] = [];
const onRejection = (err: unknown) => {
  rejections.push(err);
};

const warnings: unknown[][] = [];

beforeEach(() => {
  rejections.length = 0;
  warnings.length = 0;
  process.on('unhandledRejection', onRejection);
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args);
  });
});

afterEach(() => {
  process.off('unhandledRejection', onRejection);
  vi.restoreAllMocks();
});

/** A raw client whose cross-tenant read fails the way a missing table does. */
const failingRaw = () => {
  const queryRaw = vi.fn(() =>
    Promise.reject(new Error('nexus_active_tenants: table public.Deal does not exist'))
  );
  return { queryRaw, pinClient: { $queryRaw: queryRaw } as never };
};

const cases = [
  ['rotten-deals', startRottenDealsPoller, /rotten-deals/],
  ['stale-enrichment', startStaleEnrichmentPoller, /stale-enrichment/],
  ['ai-scoring', startAiScoringPoller, /ai-scoring/],
] as const;

describe.each(cases)('%s poller: a tick whose cross-tenant read throws', (_name, start, tag) => {
  it('logs the failure, leaves the process alive, and the next tick still runs', async () => {
    const { queryRaw, pinClient } = failingRaw();
    const poller = start({} as never, {} as never, { intervalMs: 5, pinClient });

    await new Promise((resolve) => setTimeout(resolve, 100));
    poller.stop();

    expect(queryRaw.mock.calls.length).toBeGreaterThanOrEqual(2); // still scheduled
    expect(rejections).toHaveLength(0); // nothing escaped as an unhandled rejection
    expect(warnings.length).toBeGreaterThan(0); // and the failure was not silent
    expect(String(warnings[0]?.[0])).toMatch(tag);
  });
});
