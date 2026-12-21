import { expect, it } from 'vitest';
import { registrationError } from './feedback';

it('shows the reason returned by auth for invalid registration', () => {
  expect(registrationError({ code: 'VALIDATION_ERROR', message: 'Minimum 12 characters' })).toBe('Minimum 12 characters');
  expect(registrationError('Already registered')).toBe('Already registered');
  expect(registrationError({})).toContain('Unable to create');
});
