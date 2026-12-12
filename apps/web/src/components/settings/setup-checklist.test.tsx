/**
 * The setup checklist must probe the surface the product actually reads.
 *
 * The custom-field step used to probe /bff/metadata/custom-fields, which is
 * metadata-service's own copy of the custom-field table. Nothing renders that
 * copy, so a new user following the checklist created a field that never
 * appeared: a dead end in the first ten minutes, and invisible from every
 * existing test because the probe answered 200 with an empty list.
 *
 * This asserts the call, not the source text. A rename or a move cannot satisfy
 * it, and pointing the probe back at the metadata route fails it.
 */
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const get = vi.fn(async (_endpoint: string) => ({ ok: true, data: [] }));

vi.mock('@/lib/use-bff', () => ({
  useBff: () => ({ get }),
}));

import { SetupChecklist } from './setup-checklist';

describe('SetupChecklist probes', () => {
  it('asks the crm-backed custom-fields proxy, with the entity type sent explicitly', async () => {
    render(<SetupChecklist />);

    await waitFor(() => expect(get).toHaveBeenCalled());

    const calls = get.mock.calls.map((c) => String(c[0]));

    expect(calls).toContain('/api/custom-fields?entityType=contact');

    // The metadata-service copy is a shadow table nothing renders. A probe that
    // reads it can answer 200 with an empty list forever.
    expect(calls.some((url) => url.includes('/bff/metadata/custom-fields'))).toBe(false);

    // Every probe carries a query string only where it means one; the custom
    // field one must never be reached without its entity type.
    const customField = calls.filter((url) => url.includes('custom-fields'));
    expect(customField).toEqual(['/api/custom-fields?entityType=contact']);
  });
});
