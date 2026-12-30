'use client';

import { WorkflowFields } from './workflow-fields';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { useAuthStore } from '@/stores/auth.store';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';

type Simulation = { reason: string; steps: { nodeId: string; type: string; detail: string }[] };

export function WorkflowPreview({ id, name }: { id: string; name: string }) {
  const canExecute = useAuthStore((s) => s.hasPermission('workflows:execute'));
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('{"dealName":"Sample","amount":1000}');
  const preview = useMutation({
    mutationFn: async () => {
      let payload: unknown;
      try { payload = JSON.parse(input); } catch { throw new Error('Use a JSON object for the sample data.'); }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Use a JSON object for the sample data.');
      }
      const data = await apiClients.workflow.post<Simulation>('/workflows/' + id + '/test-run', { payload });
      if (!data?.reason || !Array.isArray(data.steps)) throw new Error('Preview unavailable.');
      return data;
    },
  });
  if (!canExecute) return null;
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>Preview</Button>
      {open && (
        <Modal open title={'Preview · ' + name} onClose={() => { setOpen(false); preview.reset(); }}>
          <p className="mb-3 text-sm text-on-surface-variant">Simulate the path using sample data. No records are changed or messages sent.</p>
          <WorkflowFields legend="Sample record" rawLabel="Sample input (JSON)" value={input} disabled={preview.isPending}
            change={text=>{preview.reset();setInput(text);}}/>
          <Button onClick={() => preview.mutate()} isLoading={preview.isPending}>Preview path</Button>
          {preview.error && <p role="alert" className="mt-2 text-error">{preview.error.message}</p>}
          {preview.data && <ol aria-live="polite" className="mt-4 list-decimal space-y-2 ps-5 text-sm">
            {preview.data.steps.map((step,index) => <li key={step.nodeId}>
              <strong>Step {index+1} · {step.type.replaceAll('_',' ').toLowerCase()}</strong><p>{step.detail}</p>
            </li>)}
          </ol>}
          {preview.data && <p role="status" className="mt-2 text-sm">{preview.data.reason}</p>}
        </Modal>
      )}
    </>
  );
}
