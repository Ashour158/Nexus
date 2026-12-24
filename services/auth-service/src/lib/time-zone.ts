export function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return !!value.trim() && !/^[+-]/.test(value);
  } catch {
    return false;
  }
}
