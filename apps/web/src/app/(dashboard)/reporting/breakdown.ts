type Row = Record<string, unknown>;

export function reportLabel(value: unknown) {
  if (value == null) return '—';
  return typeof value === 'object' ? 'Complex field' : String(value);
}

// Saved groupings are already aggregated across the source. Never count a
// returned group as a single business record, even for the chart denominator.
export function breakdown(rows: Row[], field: string, savedGroup?: string) {
  const counts = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const raw = savedGroup ? row.count : 1;
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (!(field in row) || typeof count !== 'number' || !Number.isSafeInteger(count) ||
        count < 0 || !Number.isSafeInteger(total + count)) return null;
    const key = reportLabel(row[field]);
    counts.set(key, (counts.get(key) ?? 0) + count);
    total += count;
  }
  const top = Array.from(counts).sort((a, b) => b[1] - a[1]).slice(0, 10);
  return { top, total, counts };
}
