'use client';

import { useState } from 'react';
import { RelatedRecordPicker, type RelatedRecord } from '@/components/crm/record-picker';
import { useUploadDocument } from '@/hooks/use-documents';

export function DocumentUpload() {
  const [record,setRecord] = useState<RelatedRecord>({relatedToField:'dealId',relatedToId:''});
  const upload = useUploadDocument();
  const [file,setFile] = useState<File>();
  const [message,setMessage] = useState('');
  return <form className="space-y-3 rounded border border-outline-variant p-4"
    onSubmit={e=>{
      e.preventDefault();
      if (!file || !record.relatedToId || upload.isPending) return;
      const input = e.currentTarget;
      setMessage('');
      upload.mutate({file,entityType:record.relatedToField.slice(0,-2).toUpperCase(),entityId:record.relatedToId},{
        onSuccess:()=>{setMessage(file.name+' uploaded.');setFile(undefined);input.reset();},
        onError:()=>setMessage('Upload failed. Check the file format, size and record, then retry.')
      });
    }}>
    <h2 className="font-semibold">Attach a document</h2>
    <RelatedRecordPicker value={record} onChange={setRecord}/>
    <label className="block">File (up to 50 MB)
      <input className="mt-1 block" type="file" required accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.csv" onChange={e=>{
        const next=e.target.files?.[0];
        const invalid=next && next.size>50*1024*1024;
        setFile(invalid?undefined:next);
        setMessage(invalid?'Choose a file smaller than 50 MB.':'');
      }}/>
    </label>
    <button className="rounded bg-primary px-4 py-2 text-on-primary disabled:opacity-50" disabled={!file || !record.relatedToId || upload.isPending}>
      {upload.isPending?'Uploading…':'Upload document'}
    </button>
    <p role="status">{message}</p>
  </form>;
}
