'use client';

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { MigrationWizard } from './migration-wizard';

// Both entry points submit the same mapped, recoverable data-service job.
export function CsvImportDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog ref={dialog} onCancel={onClose} aria-labelledby="contact-upload-title"
      className="m-auto max-h-[88vh] w-[min(56rem,94vw)] overflow-auto rounded-2xl bg-surface p-5 text-on-surface shadow-xl backdrop:bg-on-surface/40">
      <div className="mb-4 flex items-center justify-between">
        <h2 id="contact-upload-title" className="font-semibold">Import contacts from CSV</h2>
        <button type="button" onClick={onClose} aria-label="Close import dialog"><X className="h-5 w-5" /></button>
      </div>
      <MigrationWizard onClose={onClose} />
    </dialog>
  );
}
