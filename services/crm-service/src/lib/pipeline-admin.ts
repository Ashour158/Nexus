import type { JwtPayload } from '@nexus/shared-types';
import { checkPermission, PERMISSIONS } from '@nexus/service-utils';

// A permission wildcard alone must not confer workspace ownership.
export function canConfigurePipelines(jwt: JwtPayload | null | undefined): boolean {
  return Array.isArray(jwt?.roles) && jwt.roles.includes('SUPER_ADMIN')
    && checkPermission(jwt.permissions ?? [], PERMISSIONS.SETTINGS.UPDATE);
}
