import { describe, expect, it } from 'vitest';
import { validateTiers } from './escalation.js';

describe('escalation field changes', () => {
  it('refuses a stage-controlled deal probability', () => {
    expect(() => validateTiers([{ afterMinutes: 0, action: 'SET_FIELD',
      params: { field: 'probability', value: 37 } }], 'Deal')).toThrow(/stage/);
  });
  it('refuses a field without a value, including legacy target-only rules', () => {
    expect(() => validateTiers([{ afterMinutes: 1, action: 'SET_FIELD', target: 'amount' }], 'deal'))
      .toThrow(/value/);
  });
  it('accepts explicit zero and keeps the reassignment guard', () => {
    expect(() => validateTiers([{ afterMinutes: 1, action: 'SET_FIELD',
      params: { field: 'amount', value: 0 } }], 'deal')).not.toThrow();
    expect(() => validateTiers([{ afterMinutes: 0, action: 'REASSIGN' }], 'contact')).toThrow(/owner/);
  });
});
