export const passwordHint = 'Use 12–128 characters with uppercase and lowercase letters, a number and a special character.';

export function registrationError(error: unknown): string {
  const message = error && typeof error === 'object' && 'message' in error ? error.message : error;
  return typeof message === 'string' && message.trim() && message !== '[object Object]'
    ? message
    : 'Unable to create your workspace right now. Please try again.';
}
