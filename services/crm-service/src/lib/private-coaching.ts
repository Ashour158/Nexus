// Include SQL NULL explicitly. A plain NOT comparison drops ordinary CRM tasks.
export function activityVisibility(actorId?: string) {
  return { OR: [
    { entityType: null },
    { entityType: { not: 'COACHING' } },
    ...(actorId ? [{ ownerId: actorId }] : []),
  ] };
}
