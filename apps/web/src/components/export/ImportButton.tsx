'use client';

import { useI18n } from '@/i18n/provider';

import { useState } from 'react';
import { useAuthStore } from '@/stores/auth.store';
import { Upload } from 'lucide-react';
import { CsvImportDialog } from '../import/csv-import-dialog';
import type { EntityType } from '@/lib/migration';

interface ImportButtonProps {
  module: EntityType;
  onImported?: () => void;
}

export function ImportButton({ module, onImported }: ImportButtonProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const destination = module === 'tasks' ? 'activities' : module;
  const canImport = useAuthStore(s => s.hasPermission('data:import') && s.hasPermission(destination + ':create'));
  if (!canImport) return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className="inline-flex items-center gap-1.5 rounded-md border border-outline-variant bg-surface px-3 py-1.5 text-sm text-on-surface hover:bg-surface-container-low">
        <Upload className="h-3.5 w-3.5" />
        {t('dailySales.Import', undefined, 'Import')}
      </button>
      {open && <CsvImportDialog entity={module} onImported={onImported} onClose={() => setOpen(false)} />}
    </>
  );
}
