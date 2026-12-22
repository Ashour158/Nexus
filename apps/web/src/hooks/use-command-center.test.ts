import { expect, it, vi } from 'vitest';
import { journeyItems } from './use-command-center';

vi.mock('@/lib/api-client', () => ({ apiClients: { commandCenter: {} } }));
it('opens empty and populated journeys with paged enrollments', () => {
  expect(journeyItems({ items: [] })).toEqual([]);
  const steps = [{ id: '1' }, { id: '2' }];
  expect(journeyItems(steps)).toEqual(steps);
  expect(journeyItems({ items: steps })).toEqual(steps);
  expect(() => journeyItems({})).toThrow(/invalid list/);
});
