'use client';

import { useRouter } from 'next/navigation';
import { useDeleteDocument } from '@/hooks/use-documents';
import { useAuthStore } from '@/stores/auth.store';

type Attachment = { id:string; filename:string; entityType:string; entityId:string; uploadedBy:string };

export function DeleteDocument({file, detail=false}: {file:Attachment; detail?:boolean}) {
  const remove = useDeleteDocument();
  const router = useRouter();
  const allowed = useAuthStore(s => {
    const admin = s.roles.some(role => role === 'ADMIN' || role === 'SUPER_ADMIN');
    if (admin) return s.hasPermission('settings:update');
    const resource = file.entityType.toLowerCase() + 's';
    return s.userId === file.uploadedBy && (s.hasPermission(resource + ':update') || s.hasPermission('settings:update'));
  });
  if (!allowed) return null;
  return (
    <button type="button" disabled={remove.isPending} aria-label={'Delete ' + file.filename}
      className="rounded px-3 py-2 text-sm text-error underline disabled:opacity-50"
      onClick={() => {
        if (!window.confirm('Permanently delete “' + file.filename + '” from this record and the document library?')) return;
        remove.mutate({id:file.id, entityType:file.entityType, entityId:file.entityId}, {
          onSuccess: () => { if (detail) router.replace('/documents'); },
        });
      }}>{remove.isPending ? 'Deleting…' : 'Delete'}</button>
  );
}
