type Subscription = { disconnect(): Promise<void> };
type Logger = { warn(data: Record<string, unknown>, message: string): void };

// Each factory owns a distinct consumer group. Retry only subscriptions
// that never started, even if several groups fail on the same boot.
export function superviseConsumers(
  producer: Subscription & {connect(): Promise<void>},
  factories: Record<string, () => Promise<Subscription>>, log: Logger, retryMs = 15000,
) {
  const active = new Map<string, Subscription>();
  const missing = () => Object.keys(factories).filter(key => !active.has(key));
  let connecting: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let connected = false;
  let closed = false;
  async function boot() {
    try {
      if (!connected) { await producer.connect(); connected = true; }
      for (const name of missing()) {
        if (closed) break;
        try {
          const client = await factories[name]();
          active.set(name, client);
        } catch (err) {
          log.warn({ name, err }, 'Workflow subscription unavailable. Retrying.');
        }
      }
    } catch (err) {
      log.warn({ err }, 'Workflow producer unavailable. Retrying.');
    } finally {
      if (!closed && missing().length) {
        retry = setTimeout(start, retryMs);
        retry.unref();
      }
    }
  }
  function start() {
    if (closed) return Promise.resolve();
    if (connecting) return connecting;
    clearTimeout(retry);
    connecting = boot().finally(() => { connecting = undefined; });
    return connecting;
  }
  async function stop() {
    closed = true;
    clearTimeout(retry);
    await connecting;
    for (const [name, client] of active) {
      try { await client.disconnect(); }
      catch (err) { log.warn({ name, err }, 'Could not disconnect workflow subscription'); }
    }
    active.clear();
    await producer.disconnect();
  }
  return { missing, start, stop };
}
