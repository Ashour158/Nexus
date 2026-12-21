export function toDateInput(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

// No date change means no patch, even during a repeated daylight-saving hour
// or when the original instant includes seconds the input cannot represent.
export function taskDueChange(local: string, original: string | null) {
  if (local === toDateInput(original)) return {};
  if (!local) return { dueDate: null };
  const dueDate = new Date(local).toISOString();
  if (toDateInput(dueDate) !== local) throw new Error('Invalid local time');
  return { dueDate };
}
