'use client';

import { Modal } from '@/components/ui/modal';
import { MigrationWizard } from './migration-wizard';

export function CsvImportDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal open title="Import contacts from CSV" size="xl" onClose={onClose}>
      <MigrationWizard onClose={onClose} />
    </Modal>
  );
}
