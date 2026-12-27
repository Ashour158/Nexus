'use client';

import { useContext, type ReactNode } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useRecordVisibility, type RecordCollection } from '@/hooks/use-record-visibility';

export function RecordBoundary({ collection, children }: { collection: RecordCollection; children: ReactNode }) {
  const params = useParams<{ id: string }>();
  const access = useRecordVisibility(collection, params.id);
  const ar = useContext(NavigationLocale) === 'ar';
  if (access.pending) return <p role="status" className="p-6">{ar ? 'جار التحقق من الوصول…' : 'Checking access…'}</p>;
  if (access.readableId) return <>{children}</>;
  return (
    <section className="mx-auto max-w-lg space-y-4 p-8 text-center">
      {access.failed ? <>
        <h1 role="alert" className="font-semibold">{ar ? 'تعذر التحقق من صلاحية الوصول.' : 'Unable to verify access.'}</h1>
        <button type="button" className="text-primary underline" onClick={() => void access.retry()}>
          {ar ? 'إعادة المحاولة' : 'Retry'}
        </button>
      </> : <>
        <h1 className="font-semibold">{ar ? 'السجل غير متاح' : 'Record unavailable'}</h1>
        <p>{ar ? 'قد يكون السجل محذوفًا أو لم تتم مشاركته معك. اطلب من المالك التحقق من الوصول.'
          : 'This record may have been removed or may not be shared with you. Ask the owner to check access.'}</p>
        {access.canRecheck && <button type="button" className="text-primary underline" onClick={() => void access.retry()}>
          {ar ? 'إعادة التحقق من المشاركة' : 'Check sharing again'}
        </button>}
      </>}
      <Link className="block text-primary underline" href={'/' + collection}>{ar ? 'العودة إلى القائمة' : 'Back to list'}</Link>
    </section>
  );
}
