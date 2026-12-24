import { accessDenied } from './access-denied';

export function recordUnavailable(error: unknown) {
  const e = error as { status?: number; response?: { status?: number }; code?: string } | null;
  return accessDenied(error) || e?.status === 404 || e?.response?.status === 404 || e?.code === 'NOT_FOUND';
}

export function retryFinanceRead(failureCount: number, error: unknown) {
  return !recordUnavailable(error) && failureCount < 2;
}
