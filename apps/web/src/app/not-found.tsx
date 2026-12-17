import Link from 'next/link';
import { NexusMark } from '@/components/ui/nexus-mark';

export default function NotFound() {
  return (
    <main className="access-page">
      <section className="access-form">
        <div className="public-brand"><NexusMark /> nexus</div>
        <h1 className="text-2xl font-semibold">Page not found</h1>
        <p className="mt-2 text-on-surface-variant">Check the address or open your workspace to find the record.</p>
        <Link className="mt-5 inline-block font-medium text-primary underline" href="/dashboard">Open workspace</Link>
      </section>
    </main>
  );
}
