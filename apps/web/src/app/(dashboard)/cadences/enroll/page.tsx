'use client';

import { EnrollmentForm } from '@/components/cadences/EnrollInCadence';

export default function CadenceEnrollPage() {
  return (
    <main className="max-w-3xl space-y-4 p-4">
      <h1 className="text-2xl font-semibold text-on-surface">Quick Enroll</h1>
      <section className="rounded-xl border border-outline-variant bg-surface p-4">
        <EnrollmentForm />
      </section>
    </main>
  );
}
