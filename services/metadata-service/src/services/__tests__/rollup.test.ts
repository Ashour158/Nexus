import { describe, expect, it } from 'vitest';
import {
  computeRollup,
  computeRollupFromValues,
  evaluateRollupsBatch,
} from '../rollup.js';

describe('Rollup Summary Fields engine', () => {
  it('computes exact SUM and AVG without binary floating-point drift', () => {
    const sum = computeRollup(
      { childModule: 'deal', childField: 'amount', linkField: 'accountId', function: 'SUM' },
      [{ amount: 0.1 }, { amount: 0.2 }, { amount: '100.35' }]
    );
    expect(sum.value).toBe(100.65);
    expect(sum.count).toBe(3);

    const avg = computeRollupFromValues(
      { childModule: 'deal', childField: 'amount', linkField: 'accountId', function: 'AVG' },
      [0.1, 0.2, 0.3]
    );
    expect(avg.value).toBe(0.2);
  });

  it('supports comparison and set filter operators alongside plain equality', () => {
    const rows = [
      { stage: 'WON', amount: 15000, currency: 'SAR' },
      { stage: 'WON', amount: 500, currency: 'SAR' },
      { stage: 'LOST', amount: 90000, currency: 'SAR' },
      { stage: 'OPEN', amount: 25000, currency: 'SAR' },
    ];

    const wonLarge = computeRollup(
      {
        childModule: 'deal',
        childField: 'amount',
        linkField: 'accountId',
        function: 'SUM',
        filter: { stage: { in: ['WON', 'OPEN'] }, amount: { gte: 1000 } },
      },
      rows
    );
    expect(wonLarge.value).toBe(40000);
    expect(wonLarge.count).toBe(2);

    const notLostCount = computeRollup(
      {
        childModule: 'deal',
        linkField: 'accountId',
        function: 'COUNT',
        filter: { stage: { ne: 'LOST' } },
      },
      rows
    );
    expect(notLostCount.value).toBe(3);
  });

  it('evaluates multiple parent rollup definitions in one batch pass', () => {
    const results = evaluateRollupsBatch(
      [
        {
          apiKey: 'total_won_arr',
          config: {
            childModule: 'deal',
            childField: 'amount',
            linkField: 'accountId',
            function: 'SUM',
            filter: { stage: 'WON' },
          },
        },
        {
          apiKey: 'open_tickets',
          config: {
            childModule: 'ticket',
            linkField: 'accountId',
            function: 'COUNT',
            filter: { status: { ne: 'CLOSED' } },
          },
        },
      ],
      {
        deal: [
          { stage: 'WON', amount: 12000 },
          { stage: 'WON', amount: 8000 },
          { stage: 'LOST', amount: 5000 },
        ],
        ticket: [
          { status: 'OPEN' },
          { status: 'IN_PROGRESS' },
          { status: 'CLOSED' },
        ],
      }
    );

    expect(results.total_won_arr?.value).toBe(20000);
    expect(results.open_tickets?.value).toBe(2);
  });
});
