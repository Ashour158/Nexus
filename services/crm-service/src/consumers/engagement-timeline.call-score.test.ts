import { describe, expect, it } from 'vitest';
import { projectEngagementTimelineEvent } from './engagement-timeline.consumer.js';

/**
 * A call score arrives after the call was projected, so it updates that row
 * rather than adding a second one. Two rows for one call - one with a score and
 * one without - is worse than no score, because the timeline then argues with
 * itself about the same conversation.
 */

type Row = { id: string; tenantId: string; type: string; customFields: Record<string, unknown> };

function fakeActivity(rows: Row[]) {
  const created: Row[] = [];
  const prisma = {
    activity: {
      async findFirst({ where }: { where: Record<string, any> }) {
        const wanted = where.customFields?.equals;
        return (
          rows.find(
            (row) =>
              row.tenantId === where.tenantId &&
              row.type === where.type &&
              row.customFields.sourceEventId === wanted
          ) ?? null
        );
      },
      async update({ where, data }: { where: { id: string }; data: { customFields: Record<string, unknown> } }) {
        const row = rows.find((candidate) => candidate.id === where.id);
        if (!row) throw new Error('unknown activity ' + where.id);
        row.customFields = data.customFields;
        return row;
      },
      async create({ data }: { data: Row }) {
        created.push(data);
        return data;
      },
    },
    contact: { async findFirst() { return null; } },
  };
  return { prisma, created };
}

const SCORED = {
  type: 'call.scored',
  tenantId: 't1',
  payload: {
    callLogId: 'call_1',
    providerCallSid: 'CA123',
    score: 72,
    reasons: [{ code: 'asked_question', detail: 'asked 3 questions', delta: 12 }],
    scoredAt: '2026-12-10T09:00:00.000Z',
  },
};

describe('call.scored projection', () => {
  it('writes the score and reasons onto the call row that is already there', async () => {
    const rows: Row[] = [
      { id: 'act_call', tenantId: 't1', type: 'CALL', customFields: { timelineSource: 'call', sourceEventId: 'call:CA123' } },
    ];
    const { prisma, created } = fakeActivity(rows);

    const result = await projectEngagementTimelineEvent(prisma as never, SCORED as never);

    expect(result.status).toBe('projected');
    expect(created).toHaveLength(0);
    expect(rows[0].customFields.callScore).toBe(72);
    expect(rows[0].customFields.callScoredAt).toBe('2026-12-10T09:00:00.000Z');
    expect(Array.isArray(rows[0].customFields.callScoreReasons)).toBe(true);
    // The row keeps what it had; the score is added, not substituted.
    expect(rows[0].customFields.sourceEventId).toBe('call:CA123');
    expect(rows[0].customFields.timelineSource).toBe('call');
  });

  it('is idempotent when the same score arrives twice', async () => {
    const rows: Row[] = [
      { id: 'act_call', tenantId: 't1', type: 'CALL', customFields: { timelineSource: 'call', sourceEventId: 'call:CA123' } },
    ];
    const { prisma } = fakeActivity(rows);
    await projectEngagementTimelineEvent(prisma as never, SCORED as never);
    await projectEngagementTimelineEvent(prisma as never, SCORED as never);
    expect(rows).toHaveLength(1);
    expect(rows[0].customFields.callScore).toBe(72);
  });

  it('ignores a score for a call with no timeline row', async () => {
    const { prisma, created } = fakeActivity([]);
    const result = await projectEngagementTimelineEvent(prisma as never, SCORED as never);
    expect(result.status).toBe('ignored');
    expect(created).toHaveLength(0);
  });

  it('ignores a payload that carries no score', async () => {
    const rows: Row[] = [
      { id: 'act_call', tenantId: 't1', type: 'CALL', customFields: { timelineSource: 'call', sourceEventId: 'call:CA123' } },
    ];
    const { prisma } = fakeActivity(rows);
    const result = await projectEngagementTimelineEvent(prisma as never, {
      type: 'call.scored',
      tenantId: 't1',
      payload: { providerCallSid: 'CA123' },
    } as never);
    expect(result.status).toBe('ignored');
    expect(rows[0].customFields.callScore).toBeUndefined();
  });
});
