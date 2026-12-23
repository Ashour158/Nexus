import { publishedDocuments } from '@nexus/shared-types';
import type { ReactNode } from 'react';

export const dynamic = 'force-dynamic';

export default function RegistrationLayout({ children }: { children: ReactNode }) {
  const mode = process.env.NEXUS_REGISTRATION_MODE;
  if (mode === 'pilot') {
    return <>
      <aside className="bg-amber-50 px-4 py-3 text-center text-sm text-amber-950">
        Sales pilot · Use test identities and fictitious customer data only.
      </aside>
      {children}
    </>;
  }
  if (mode && !publishedDocuments(process.env)) {
    return (
      <main className="mx-auto max-w-lg space-y-4 px-6 py-20">
        <h1 className="text-2xl font-semibold">New workspace registration is closed</h1>
        <p>Registration will open once the terms of service and privacy notice are published.</p>
        <a className="underline" href="/login">Sign in to an existing workspace</a>
      </main>
    );
  }
  return children;
}
