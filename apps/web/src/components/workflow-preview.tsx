'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { apiClients } from '@/lib/api-client';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';

type Simulation = { simulated: boolean; steps: { nodeId: string; type: string; detail: string }[] };

export function WorkflowPreview({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('{"dealName":"Sample","amount":1000}');
  const preview = useMutation({
    mutationFn: async () => {
      const payload: unknown = JSON.parse(input);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Use a JSON object for the sample data.');
      }
      const data = await apiClients.workflow.post<Simulation>('/workflows/' + id + '/simulate', { payload });
      if (!data?.simulated || !Array.isArray(data.steps)) throw new Error('Preview unavailable.');
      return data;
    },
  });
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>Test run</Button>
      {open && (
        <Modal open title={'Preview · ' + name} onClose={() => { setOpen(false); preview.reset(); }}>
          <p className="mb-3 text-sm text-on-surface-variant">Simulate the path using sample data. No records are changed or messages sent.</p>
          <label className="block text-sm">Sample input (JSON)
            <textarea className="mt-2 w-full rounded-md border border-outline-variant bg-surface p-2 font-mono"
              rows={4} value={input} disabled={preview.isPending}
              onChange={event => { preview.reset(); setInput(event.target.value); }} />
          </label>
          <Button onClick={() => preview.mutate()} isLoading={preview.isPending}>Simulate</Button>
          {preview.error && <p role="alert" className="mt-2 text-error">{preview.error.message}</p>}
          {preview.data && <ol aria-live="polite" className="mt-4 list-decimal space-y-2 ps-5 text-sm">
            {preview.data.steps.map(step => <li key={step.nodeId}>
              <strong>{step.type} · {step.nodeId}</strong><p>{step.detail}</p>
            </li>)}
          </ol>}
        </Modal>
      )}
    </>
  );
}
