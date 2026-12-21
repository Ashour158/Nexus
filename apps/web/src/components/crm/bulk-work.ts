export type WorkRow = { id: string; subject: string; updatedAt?: string | Date };
export type WorkAction = 'archive' | 'LOW' | 'NORMAL' | 'MEDIUM' | 'HIGH' | 'URGENT';
type Result = { id: string; deleted?: boolean; priority?: string };
export type WorkIssue = { id: string; subject: string; reason: string };

// Use the same guarded endpoint as a single edit. No implicit retry after a
// disconnect: the service may have committed before the response was lost.
export async function applyWork(
  rows: WorkRow[], action: WorkAction, write: (id: string) => Promise<Result>
) {
  const unique = [...new Map(rows.map(row => [row.id, row])).values()];
  if (!unique.length || unique.length > 100) throw new Error('Select 1 to 100 records on this page.');
  const issues: WorkIssue[] = [];
  for (const row of unique) {
    try {
      const result = await write(row.id);
      if (result.id === row.id && (action === 'archive' ? result.deleted === true : result.priority === action)) continue;
    } catch (error) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      if (status === 409 || status === 412) {
        issues.push({ ...row, reason: 'Record changed. Refresh and review before retrying.' });
        continue;
      }
      if (status === 403 || status === 423) {
        issues.push({ ...row, reason: status === 423 ? 'Record locked' : 'No permission' });
        continue;
      }
    }
    issues.push({ ...row, reason: 'Change unconfirmed. Check the record before retrying.' });
  }
  return { changed: unique.length - issues.length, issues };
}
