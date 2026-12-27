export type JourneyOption = {id: string; name: string};

/** Both picker endpoints return arrays. A full last page needs one more read. */
export async function journeyOptions(read: (page: number) => Promise<JourneyOption[]>, signal?: AbortSignal) {
  const rows = new Map<string, JourneyOption>();
  for (let page = 1; ; page++) {
    signal?.throwIfAborted();
    const batch = await read(page);
    for (const item of batch) {
      if (rows.has(item.id)) throw new Error('Choices changed while loading. Please refresh.');
      rows.set(item.id, {id:item.id, name:item.name});
    }
    if (batch.length < 100) return [...rows.values()];
  }
}
