import { createHttpClient, ValidationError } from '@nexus/service-utils';
import type { JwtPayload } from '@nexus/shared-types';

const directory = createHttpClient({ baseURL: process.env.AUTH_SERVICE_URL ?? 'http://auth-service:3000' });

export async function verifyContactOwner(jwt: Pick<JwtPayload, 'tenantId' | 'sub'>, token: string | undefined, target?: string) {
  if (!target || target === jwt.sub) return;
  const result = token && jwt.tenantId && await directory.get<{
    success: boolean; data?: { data?: { id: string; isActive: boolean; tenantId?: string }[] };
  }>('/api/v1/me/directory?forContact=true&limit=1&userId=' + encodeURIComponent(target),
    { authorization: token }).catch(() => null);
  if (!result || !result.success || !result.data?.data?.some(user =>
    user.id === target && user.isActive === true &&
    (user.tenantId === undefined || user.tenantId === jwt.tenantId))) {
    throw new ValidationError('Choose an active contact owner in this workspace.');
  }
}
