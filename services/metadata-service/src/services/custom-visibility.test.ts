import { expect, it } from 'vitest';
import type { JwtPayload } from '@nexus/shared-types';
import { customOwner } from './custom-visibility.js';

it('keeps ordinary custom module reads and writes private unless explicitly delegated', () => {
  const user = (permissions:string[]) => ({sub:'rep',permissions}) as JwtPayload;
  expect(customOwner(user(['data:read']))).toBe('rep');
  expect(customOwner(user(['data:read','data:update']), true)).toBe('rep');
  expect(customOwner(user(['data:read:all','data:update']),true)).toBe('rep');
  expect(customOwner(user(['data:read:all']))).toBeUndefined();
  expect(customOwner(user(['data:*']), true)).toBeUndefined();
  expect(customOwner(user(['*']), true)).toBeUndefined();
});
