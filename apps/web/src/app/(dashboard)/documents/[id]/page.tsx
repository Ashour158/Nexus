'use client';
import { DownloadDocument } from '@/components/documents/DownloadDocument';

import { DeleteDocument } from '@/components/documents/DeleteDocument';

import { useParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/stores/auth.store';
import { useUsers } from '@/hooks/use-users';
import type { FileRecord } from '@/hooks/use-documents';
import { apiClients } from '@/lib/api-client';

export default function DocumentDetailPage() {
  const {id} = useParams<{id:string}>();
  const canRead = useAuthStore(s=>s.hasPermission('settings:read'));
  return canRead ? <Detail id={id}/> : <p>Workspace file access requires administrator permission.</p>;
}

const destinations:Record<string,string>={DEAL:'deals',CONTACT:'contacts',ACCOUNT:'accounts',LEAD:'leads',QUOTE:'quotes'};
function Detail({id}:{id:string}) {
  const tenant=useAuthStore(s=>s.tenantId);
  const {data:file,isLoading}=useQuery({
    queryKey:['documents','metadata',tenant,id],
    queryFn:()=>apiClients.storage.get<FileRecord>('/files/'+encodeURIComponent(id))
  });
  const users=useUsers({limit:100});
  if(isLoading) return <p>Loading document…</p>;
  if(!file) return <p role="alert">Document unavailable. <Link href="/documents">Back to library</Link></p>;
  const uploader=users.data?.data.find(u=>u.id===file.uploadedBy);
  const route=destinations[file.entityType];
  return <section className="space-y-5 p-5">
    <Link href="/documents" className="text-primary">Document Library</Link>
    <h1 className="break-words text-xl font-semibold">{file.filename}</h1>
    <dl className="grid grid-cols-[auto_1fr] gap-3 text-sm">
      <dt>File type</dt><dd className="break-all">{file.mimeType}</dd>
      <dt>Size</dt><dd>{file.sizeBytes.toLocaleString()} bytes</dd>
      <dt>Uploaded</dt><dd><time dateTime={file.createdAt}>{new Date(file.createdAt).toLocaleString()}</time></dd>
      <dt>Uploaded by</dt><dd>{uploader ? [uploader.firstName,uploader.lastName].join(' ') : 'Name unavailable'}</dd>
      <dt>Linked record</dt><dd>{route?<Link className="underline" href={'/'+route+'/'+encodeURIComponent(file.entityId)}>Open {file.entityType.toLowerCase()}</Link>:'Unavailable'}</dd>
    </dl>
    <DownloadDocument className="inline-block rounded bg-primary px-4 py-2 text-on-primary" id={file.id} filename={file.filename} label="Download"/>
    <DeleteDocument file={file} detail/>
  </section>;
}
