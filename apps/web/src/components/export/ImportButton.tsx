'use client';

import { useState } from 'react';
import { Upload } from 'lucide-react';
import { CsvImportDialog } from '../import/csv-import-dialog';
import type { EntityType } from '@/lib/migration';

interface ImportButtonProps {
  module: EntityType;
  onImported?: () => void;
}

export function ImportButton({ module, onImported }: ImportButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm text-on-surface hover:bg-surface-container-low">
        <Upload className="h-3.5 w-3.5" />
        Import
      </button>
      {open && <CsvImportDialog entity={module} onImported={onImported} onClose={() => setOpen(false)} />}
    </>
  );
}
