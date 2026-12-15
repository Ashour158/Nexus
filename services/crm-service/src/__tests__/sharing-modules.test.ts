import { describe, expect, it } from 'vitest';
import { SHARING_MODULES, sharingModuleFor } from '../lib/record-sharing-guard.js';
import { loadRecordForAccess } from '../lib/sharing.js';

/**
 * Every module the sharing guard matches must be a module the loader can load.
 *
 * The guard used to singularise by dropping the last character, so `activities`
 * became `activitie`, `loadRecordForAccess` fell to `default: return null`, and
 * the guard answered 404 for every `/activities/:id` request - for the owner as
 * well as for a refused caller. Nothing caught it: the type was widened to
 * `never` at the call site, and the only harness that registers the guard the way
 * `server.ts` does is the sharing suite, which did not register it until the
 * sub-route refusal case did.
 *
 * So these cases ask the question that would have caught it, of the map rather
 * than of one hard-coded pair: for every prefix the guard knows, does the loader
 * return a record when the row exists? A module that the switch does not handle
 * returns null here even though the stub answers every delegate.
 */

const ROW = { id: 'rec-1', ownerId: 'user-1', territoryId: 'territory-1' };

/** A client whose every delegate answers, recording which one was asked. */
function stubPrisma() {
  const calls: string[] = [];
  const delegate = (name: string) => ({
    findFirst: async () => {
      calls.push(name);
      return ROW;
    },
  });
  return {
    calls,
    client: {
      lead: delegate('lead'),
      deal: delegate('deal'),
      account: delegate('account'),
      contact: delegate('contact'),
      activity: delegate('activity'),
    },
  };
}

describe('record-sharing guard: module names', () => {
  it('the loader handles every module the guard maps to', async () => {
    for (const [prefix, module] of Object.entries(SHARING_MODULES)) {
      const { client, calls } = stubPrisma();
      const record = await loadRecordForAccess(client as never, 'tenant-1', module, ROW.id);
      expect(record, `${prefix} -> ${module}: the loader returned null`).not.toBeNull();
      expect(calls, `${prefix} -> ${module}: the loader asked the wrong delegate`).toEqual([module]);
    }
  });

  it('every prefix in the map is reachable from a URL', () => {
    for (const [prefix, module] of Object.entries(SHARING_MODULES)) {
      expect(sharingModuleFor(`/api/v1/${prefix}/:id`), prefix).toBe(module);
      expect(sharingModuleFor(`/api/v1/${prefix}/:id/timeline`), prefix).toBe(module);
    }
  });

  it('activities resolves to activity, and is not singularised by dropping a character', () => {
    expect(sharingModuleFor('/api/v1/activities/:id')).toBe('activity');
    expect(sharingModuleFor('/activities/:activityId')).toBe('activity');
    expect(SHARING_MODULES.activities).toBe('activity');
  });
});
