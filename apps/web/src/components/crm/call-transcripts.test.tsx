import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { CallTranscripts } from './call-transcripts';

afterEach(() => { vi.unstubAllGlobals(); });

it.each(['contactId', 'dealId'])('shows an extract and full call transcript scoped by %s', async key => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ data: [
    { id: 'call', startedAt: '2026-01-01', transcriptText: 'Hello. We will send terms.' },
    { id: 'other', transcriptText: null },
  ] }));
  vi.stubGlobal('fetch', fetcher);
  render(<QueryClientProvider client={new QueryClient()}>
    <CallTranscripts {...(key === 'dealId' ? { dealId: 'record' } : { contactId: 'record' })} />
  </QueryClientProvider>);
  expect(await screen.findByText('We will send terms.')).toBeInTheDocument();
  expect(screen.getByText('Hello. We will send terms.')).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith('/api/telephony/calls?' + key + '=record');
});
