// Bound fan-out on large boards and stop scheduling requests when a view changes.
export async function lookup<T>(ids: string[], read: (id: string) => Promise<T>, signal: AbortSignal) {
  const values = new Map<string, T>();
  let cursor = 0;
  async function worker() {
    while (cursor < ids.length && !signal.aborted) {
      const id = ids[cursor++]!;
      try {
        values.set(id, await read(id));
      } catch {
        // Missing key means unavailable, distinct from a confirmed empty result.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  return Object.fromEntries(values);
}
