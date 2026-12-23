import { publishedDocuments } from '@nexus/shared-types';
import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Terms of service | Nexus CRM' };

export default function DocumentPage() {
  const documents = publishedDocuments(process.env);
  if (documents) redirect(documents.terms);
  return (
    <section className="space-y-4 leading-relaxed">
      <h1>Terms of service</h1>
      <p>Public registration is closed. Only invited pilot participants should use this service.</p>
      <p>This workspace is for authorized product evaluation only. Use fictitious records and test transactions. Do not enter customer information, send real orders or rely on pilot records for business decisions.</p>
      <a href="/login" className="underline">Return to sign in</a>
    </section>
  );
}
