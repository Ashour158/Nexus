// A stable display code distinguishes peers across pages and searches. It is
// not a credential or an identifier accepted by any write endpoint.
export function memberCode(value: string): string {
  let code = 2166136261;
  for (const c of value) code = Math.imul(code ^ c.charCodeAt(0), 16777619);
  return (code >>> 0).toString(36).toUpperCase().padStart(7, '0');
}

export function memberLabel(member: { id: string; firstName?: string; lastName?: string; directoryLabel?: string; email?: string | null }): string {
  const name = [member.firstName, member.lastName].filter(Boolean).join(' ').trim() || 'Team member';
  return [name, member.directoryLabel, member.email || memberCode(member.id)].filter(Boolean).join(' \u00b7 ');
}
