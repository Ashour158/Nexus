import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowPreview } from './workflow-preview';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api-client', () => ({ apiClients: { workflow: { post } } }));

describe('Saved workflow preview', () => {
  it('rejects invalid samples locally and shows the server stop reason even for empty traces', async () => {
    post.mockResolvedValueOnce({ steps: [], reason: 'Trigger filters did not match.' });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkflowPreview id="flow" name="Qualify" />
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const sample = screen.getByRole('textbox', { name: 'Sample input (JSON)' });
    const submit = screen.getByRole('button', { name: 'Preview path' });
    fireEvent.change(sample, { target: { value: '[]' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent('Use a JSON object');
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(sample, { target: { value: '{"amount":42}' } });
    fireEvent.click(submit);
    expect(await screen.findByRole('status')).toHaveTextContent('Trigger filters did not match.');
    expect(post).toHaveBeenCalledWith('/workflows/flow/test-run', { payload: { amount: 42 } });
    fireEvent.change(sample, { target: { value: '{}' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
