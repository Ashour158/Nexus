export type SyncJobType = 'GMAIL_SYNC' | 'CALENDAR_SYNC';

export function supportedSyncJobs(provider?: string): SyncJobType[] {
  if (provider === 'google') return ['GMAIL_SYNC', 'CALENDAR_SYNC'];
  if (provider === 'microsoft') return ['CALENDAR_SYNC'];
  return [];
}
