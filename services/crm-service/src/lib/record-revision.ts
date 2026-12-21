import { NexusError } from '@nexus/service-utils';

function changed(): never {
  throw new NexusError('STALE_RECORD', 'This record changed. Refresh and review before retrying.', 412);
}

// Bind the SQL update to the same revision that was checked before validation.
// Omission preserves existing clients. Weak, malformed and wildcard values fail closed.
export function recordRevision(previous: Date, ifMatch?: string) {
  if (ifMatch === undefined) return {};
  if (ifMatch !== '"' + previous.toISOString() + '"') return changed();
  return { updatedAt: previous };
}

export function revisionFailure(error: unknown, ifMatch?: string): never {
  if (ifMatch !== undefined && (error as { code?: string } | null)?.code === 'P2025') return changed();
  throw error;
}
