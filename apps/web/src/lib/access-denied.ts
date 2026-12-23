/** Axios rejects with response.status. Fetch adapters can attach status directly. */
export function accessDenied(error: unknown): boolean {
  const failure = error as { status?: number; response?: { status?: number }; code?: string } | null;
  return failure?.response?.status === 403 || failure?.status === 403 || failure?.code === 'FORBIDDEN';
}
