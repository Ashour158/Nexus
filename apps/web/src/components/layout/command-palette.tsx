'use client';

import { useCallback, useState } from 'react';
import { GlobalSearch } from '@/components/search/global-search';
import { QuickCreateDialog, quickActions, type QuickAction } from '@/components/quick-create-fab';
import { useNavLabel } from './navigation-locale';

const actions = ['lead', 'deal', 'task', 'call'] as const;

interface Props {
  open: boolean;
  onClose: () => void;
}

export function CommandPalette({ open, onClose }: Props) {
  const label = useNavLabel();
  const [action, setAction] = useState<QuickAction | null>(null);
  const close = useCallback(() => {
    setAction(null);
    onClose();
  }, [onClose]);

  if (!open) return null;
  if (action) return <QuickCreateDialog type={action} onClose={close} />;

  return (
    <GlobalSearch
      onOpenChange={close}
      commands={actions.map((type) => ({
        name: label(quickActions[type]),
        run: () => setAction(type),
      }))}
    />
  );
}
