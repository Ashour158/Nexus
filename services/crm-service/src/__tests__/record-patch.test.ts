import { expect, it } from 'vitest';
import { RecordAccountPatch, RecordContactPatch, RecordLeadPatch } from '../lib/record-patch.js';

it('accepts empty receipt values without resetting any omitted data or allowing invalid formats', () => {
  for (const schema of [RecordAccountPatch, RecordContactPatch, RecordLeadPatch]) {
    expect(schema.parse({ email: null, phone: null })).toEqual({ email: null, phone: null });
    expect(schema.safeParse({ email: 'broken' }).success).toBe(false);
    expect(schema.safeParse({ ownerId: null }).success).toBe(false);
  }
  expect(RecordAccountPatch.parse({ annualRevenue: null })).toEqual({ annualRevenue: null });
  expect(RecordAccountPatch.safeParse({ name: null }).success).toBe(false);
});
