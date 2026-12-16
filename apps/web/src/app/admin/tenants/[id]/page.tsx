import { redirect } from 'next/navigation';

// Folded into the unified Setup area. Kept so the old /admin URL never 404s.
export default async function AdminTenantDetailRedirect({ params: pendingParams }: { params: Promise<{ id: string }> }) {
  const params = await pendingParams;
  redirect(`/settings/tenants/${params.id}`);
}
