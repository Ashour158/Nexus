'use client';

import { useQuery } from '@tanstack/react-query';

interface Call {
  id: string;
  startedAt: string;
  transcriptProvider?: string;
  transcriptText?: string;
  outcome?: string;
}

// Extract a next step in the speaker's words without sending data to another vendor.
export function callSummary(text: string) {
  const sentences = text.trim().split(/(?<=[.!?])\s+|\n+/);
  const action = sentences.find(sentence => /\b(next step|follow up|send|meet|agree|schedule|will|pricing|budget|deadline)\b/i.test(sentence));
  const summary = action || sentences[0];
  return summary.length > 220 ? summary.slice(0, 217) + '…' : summary;
}

export function CallTranscripts(props: { contactId: string } | { dealId: string }) {
  const filter = new URLSearchParams(props).toString();
  const calls = useQuery({
    queryKey: ['telephony', 'transcripts', filter],
    queryFn: async () => {
      const response = await fetch('/api/telephony/calls?' + filter);
      if (!response.ok) throw new Error('Call history unavailable');
      const { data } = await response.json() as { data: Call[] };
      return data.filter(call => call.transcriptText?.trim());
    },
  });
  if (calls.isError) return <p role="status" className="text-sm text-on-surface-variant">Call transcripts are unavailable.</p>;
  if (!calls.data?.length) return null;
  return (
    <section aria-label="Call transcripts" className="mb-4 space-y-2">
      <h3 className="font-semibold">Call summaries</h3>
      {calls.data.map(call => (
        <article key={call.id} className="rounded-lg border border-outline-variant p-3 text-sm">
          <p className="text-xs text-on-surface-variant">
            {new Date(call.startedAt).toLocaleString()}
            {call.outcome && ' · ' + call.outcome}
            {call.transcriptProvider === 'stub' && ' · Sample transcript'}
          </p>
          <p className="my-2">{callSummary(call.transcriptText!)}</p>
          <details>
            <summary className="cursor-pointer font-medium text-primary">Full transcript</summary>
            <p className="mt-2 whitespace-pre-wrap break-words">{call.transcriptText}</p>
          </details>
        </article>
      ))}
    </section>
  );
}
