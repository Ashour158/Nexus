import { expect, it } from 'vitest';
import { RecordDealPatch, RecordLeadPatch } from './record-patch.js';

it('accepts imported staff keys on deal and lead edits and rejects malformed identifiers', () => {
  for (const patch of [RecordDealPatch, RecordLeadPatch]) {
    expect(patch.safeParse({ ownerId: 'staff-42_east' }).success).toBe(true);
    for (const ownerId of ['', '../staff', 'a'.repeat(129), null]) {
      expect(patch.safeParse({ ownerId }).success).toBe(false);
    }
  }
});
