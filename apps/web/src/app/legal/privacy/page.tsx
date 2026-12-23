import { publishedDocuments } from '@nexus/shared-types';
import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Privacy notice | Nexus CRM' };

export default function DocumentPage() {
  const documents = publishedDocuments(process.env);
  if (documents) redirect(documents.privacy);
  return (
    <section className="space-y-4 leading-relaxed">
      <h1>Privacy notice</h1>
      <p>Public registration is closed. Only invited pilot participants should use this service.</p>
      <p>Use a test identity and synthetic CRM records. Account details, workspace activity and diagnostic logs may be stored during evaluation. Contact your pilot administrator to request access or removal. Do not upload personal or confidential customer data.</p>
      <a href="/login" className="underline">Return to sign in</a>
    </section>
  );
}
