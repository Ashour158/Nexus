import { it, vi, expect } from 'vitest';
import { superviseConsumers } from './startup.js';
it('recovers after missing topics without restarting healthy groups or retaining retries after shutdown', async () => {
  vi.useFakeTimers();
  try {
    const producer={connect:vi.fn(),disconnect:vi.fn()};
    const client={disconnect:vi.fn()};
    const later=vi.fn().mockRejectedValueOnce(new Error('missing topic')).mockResolvedValue(client);
    const healthy=vi.fn().mockResolvedValue(client);
    const supervisor=superviseConsumers(producer,{later,healthy},{warn:vi.fn()},100);
    await Promise.all([supervisor.start(),supervisor.start()]);
    expect(supervisor.missing()).toEqual(['later']);
    await vi.advanceTimersByTimeAsync(110);
    expect(supervisor.missing()).toEqual([]);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(2);
    await supervisor.stop();
    await vi.advanceTimersByTimeAsync(110);
    expect(client.disconnect).toHaveBeenCalledTimes(2);
    expect(producer.disconnect).toHaveBeenCalledOnce();
    expect(healthy).toHaveBeenCalledOnce();
  } finally {vi.useRealTimers();}
});
