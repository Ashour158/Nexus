// Legacy CRM projections copied values into immutable activity descriptions.
// Restrict the generated format wherever nested rows reach HTTP clients, including
// account previews and timeline shapes that omit the customFields discriminator.
export function removeDealProjectionCopies(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(removeDealProjectionCopies);
    return;
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) return;
  const row = value as Record<string, unknown>;
  const generated = (row.customFields as {sourceEventType?:string} | undefined)?.sourceEventType === 'deal.created';
  if (generated && row.description) row.description = null;
  for (const field of ['description','content','preview','snippet']) {
    const value = row[field];
    if (typeof value === 'string' && /^Amount: [^|]+\| Pipeline: .*\| Stage: /.test(value)) {
      row[field] = 'Open the deal for current details.';
    }
  }
  for (const child of Object.values(row)) removeDealProjectionCopies(child);
}
