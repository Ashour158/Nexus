import { NextRequest, NextResponse } from 'next/server';

/**
 * Field-level security, as CRM enforces it.
 *
 * This route replaced a proxy to metadata-service's `FieldPermission` table
 * (`objectType` / `fieldName` / `allowedRoles`), which nothing enforced: an
 * administrator could save a restriction there, see it in the settings list, and
 * the data stayed readable. crm-service's `FieldPermission` (`module` / `field` /
 * `roleName` / `canRead` / `canEdit`) is the table `maskFieldPermissions` and
 * `applyFieldPermissions` read on the account, contact, deal and lead paths, so
 * this is the only field-permission endpoint the app talks to now.
 *
 * The metadata route was deleted in the same commit, deliberately: two paths to
 * the same idea is how the wrong one gets used again.
 */
const C = process.env.CRM_SERVICE_URL || 'http://localhost:3001';

function fwd(req: NextRequest): HeadersInit {
  return {
    'x-tenant-id': req.headers.get('x-tenant-id') ?? 'default',
    authorization: req.headers.get('authorization') ?? '',
    'Content-Type': 'application/json',
  };
}

export async function GET(req: NextRequest) {
  const qs = req.nextUrl.searchParams.toString();
  const res = await fetch(`${C}/api/v1/field-permissions${qs ? `?${qs}` : ''}`, {
    headers: fwd(req),
    cache: 'no-store',
  });
  return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
}

export async function POST(req: NextRequest) {
  const body = await req.text();
  const res = await fetch(`${C}/api/v1/field-permissions`, {
    method: 'POST',
    headers: fwd(req),
    body,
  });
  return NextResponse.json(await res.json().catch(() => ({})), { status: res.status });
}
