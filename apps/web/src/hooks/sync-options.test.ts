import { expect, it } from 'vitest';
import { supportedSyncJobs } from './sync-options';

it('offers only supported jobs and removes options when a connection disappears', () => {
  expect(supportedSyncJobs('google')).toEqual(['GMAIL_SYNC', 'CALENDAR_SYNC']);
  expect(supportedSyncJobs('microsoft')).toEqual(['CALENDAR_SYNC']);
  expect(supportedSyncJobs('salesforce')).toEqual([]);
  expect(supportedSyncJobs()).toEqual([]);
});
