import { afterEach, expect, it, vi } from 'vitest';
import { startWebhookDeliveryPoller } from './webhook-delivery.poller.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('survives discovery failure, isolates a failed tenant and resumes without exposing errors', async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const activeTenantIds = vi.fn().mockRejectedValueOnce(new Error('private query'))
    .mockResolvedValue(['first', 'second']);
  const processDeliveryQueue = vi.fn().mockRejectedValueOnce(new Error('private payload')).mockResolvedValue(1);
  const poller = startWebhookDeliveryPoller({ activeTenantIds, processDeliveryQueue } as never, { intervalMs: 50 });
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(processDeliveryQueue.mock.calls).toEqual([[25, 'first'], [25, 'second']]);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private');
    poller.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(activeTenantIds).toHaveBeenCalledTimes(2);
  } finally {
    poller.stop();
  }
});

it('does not run overlapping discovery or direct delivery during a slow sweep', async () => {
  const activeTenantIds = vi.fn().mockResolvedValue(['first']);
  const processDeliveryQueue = vi.fn().mockResolvedValue(2);
  const poller = startWebhookDeliveryPoller({ activeTenantIds, processDeliveryQueue } as never);
  try {
    const pass = poller.sweep();
    const other = poller.sweep();
    const direct = poller.runOnce('second');
    expect(await Promise.all([pass, other, direct])).toEqual([2, 0, 0]);
    expect(activeTenantIds).toHaveBeenCalledTimes(1);
    expect(await poller.runOnce('second')).toBe(2);
  } finally {
    poller.stop();
  }
});
