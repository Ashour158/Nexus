import { describe, expect, it, vi } from 'vitest';
import { loadScheduledDownload } from '../schedule-runner.js';
import { selectAudience } from '../report-audience.js';

const owner = { sub: 'a', email: 'owner@example.test', roles: [], permissions: ['analytics:read', 'analytics:export', 'settings:read'] };
const user = { ...owner, sub: 'b', email: 'reader@example.test' };
const report = { ownerId: owner.sub, tenantId: 'workspace', isShared: true };
const schedule = { report, tenantId: report.tenantId, recipients: [owner.email, user.email] };

describe('scheduled report membership at delivery time', () => {
  it('deduplicates mailboxes and keeps owner checks separate from delivery', () => {
    const result = selectAudience({ ...schedule, recipients: [user.email, ' READER@example.test '] }, [owner, user]);
    expect(result.recipientIds).toEqual(['b']);
    expect(result.audience.map(a => a.sub)).toEqual(['b', 'a']);
    expect(result.recipients).toEqual([user.email]);
  });

  it('excludes revoked or ambiguous recipients and reports the count without leaking addresses', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const members of [[owner], [owner, { ...user, permissions: ['analytics:read'] }],
        [owner, user, { ...user, sub: 'other' }]]) {
        expect(selectAudience(schedule, members).recipientIds).toEqual(['a']);
      }
      expect(selectAudience({ ...schedule, report: { ...report, isShared: false } }, [owner, user]).recipientIds).toEqual(['a']);
      expect(warn).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalledWith('Scheduled report excluded ineligible recipients', { excluded: 1 });
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an empty audience, duplicate owner or wrong workspace', () => {
    expect(() => selectAudience({ ...schedule, recipients: [user.email] }, [owner])).toThrow(/access revoked/);
    expect(() => selectAudience(schedule, [owner, user, owner])).toThrow(/access revoked/);
    expect(() => selectAudience({ ...schedule, tenantId: 'other' }, [owner, user])).toThrow(/ownership/);
  });
});

it('accepts canonical run times and expires a download exactly at seven days', async () => {
  vi.stubEnv('INTERNAL_SERVICE_TOKEN', 'test');
  const now = Date.UTC(2026, 0, 8);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const findFirst = vi.fn().mockResolvedValue(null);
  const db = { reportSchedule: { findFirst } } as unknown as Parameters<typeof loadScheduledDownload>[0];
  const download = (run: string) => loadScheduledDownload(db, 'workspace', 'a', 'saved', 'id', run);
  try {
    for (const run of ['2026-01-08', new Date(now + 1).toISOString(), new Date(now - 7 * 86400000).toISOString()]) {
      expect(await download(run)).toBeNull();
    }
    expect(findFirst).not.toHaveBeenCalled();
    expect(await download(new Date(now).toISOString())).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
    vi.unstubAllEnvs();
  }
});
