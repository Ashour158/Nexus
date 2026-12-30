'use client';
import Link from 'next/link';
import { useUsers } from '@/hooks/use-users';
import { useState, type FormEvent } from 'react';
import { useBff } from '@/lib/use-bff';

export function ReadinessPreview() {
  const directory = useUsers({forLead:true});
  const { get, post } = useBff();
  const [result, setResult] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  async function run(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = new FormData(e.currentTarget);
    const discountPct = Number(fields.get('discount'));
    const amount = Number(fields.get('amount'));
    const discountAmount = Math.round(amount * discountPct) / 100;
    const query = new URLSearchParams({
      preview: 'lead',
      industry: String(fields.get('industry')),
      country: String(fields.get('country')),
    });
    setBusy(true);
    try {
      const [owner, policy, money] = await Promise.all([
        get<{ owner: string | null }>('/bff/crm/assignment-rules?' + query),
        post<{ name: string; matched: boolean }[]>('/bff/workflow/approval/policies/preview', {
          module: 'quote',
          payload: {
            subtotal: amount,
            discountPct,
            discountPercent: discountPct,
            discountAmount,
            total: amount - discountAmount,
          },
        }),
        get<{ code: string; isBase: boolean }[]>('/bff/finance/currencies'),
      ]);
      const people = owner.data?.owner ? await directory.refetch() : undefined;
      const person = !people?.isError && people?.data?.data.find(p => p.id === owner.data?.owner);
      const currency = Array.isArray(money.data) ? money.data.find((c) => c.isBase)?.code : null;
      const active = Array.isArray(policy.data) ? policy.data : null;
      setResult([
        !owner.ok
          ? 'Routing unavailable. Check assignment access.'
          : !owner.data?.owner
            ? 'No eligible owner matched. Check active membership, lead read and update access, criteria and remaining sales capacity.'
            : person
              ? 'Proposed owner · ' +
                [person.firstName, person.lastName, person.email].filter(Boolean).join(' ')
              : 'A rule matched. Check that the owner is active and accessible.',
        !active
          ? 'Quote policy lookup unavailable.'
          : !active.length
            ? 'No active quote policies found. The first finance request uses Sales Manager review only if no policy exists, including disabled policies.'
            : 'Matching quote policies · ' +
              (active
                .filter((p) => p.matched)
                .map((p) => p.name)
                .join(', ') || 'None'),
        !money.ok
          ? 'Base currency lookup unavailable.'
          : currency
            ? 'Base currency · ' + currency
            : 'Set a base currency before quoting.',
      ]);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rounded-lg border border-outline-variant p-4">
      <h2 className="font-semibold">Check a first sale</h2>
      <p className="my-2 text-sm">
        Preview lead routing and quote rules using a sample before tax. This does not assign a record, advance
        the queue or submit an approval. Pricing and margin checks still run at submission.
      </p>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={run} onChange={() => setResult([])}>
        <fieldset disabled={busy} className="contents">
          {['Country', 'Industry', 'List amount', 'Discount (%)'].map((label, i) => (
            <label key={label} className="text-sm">
              {label}
              <input
                className="block w-full rounded border bg-surface p-2"
                name={['country', 'industry', 'amount', 'discount'][i]}
                type={i < 2 ? 'text' : 'number'}
                maxLength={100}
                required={i > 1}
                min={i === 2 ? 1 : 0}
                max={i === 3 ? 100 : undefined}
                step="0.01"
                defaultValue={['Egypt', 'Healthcare', '10000', '25'][i]}
              />
            </label>
          ))}
          <button className="rounded bg-primary p-2 text-on-primary">
            {busy ? 'Checking…' : 'Preview rules'}
          </button>
        </fieldset>
      </form>
      {result.length > 0 && !result[0].startsWith('Proposed owner') && (
        <div className="mt-3 border-l-4 border-warning p-3" role="alert">
          Routing needs attention. Review capacity and add an eligible fallback before enabling automatic assignment.
          {' '}<Link className="underline" href="/leads?queue=unassigned">Review unassigned leads</Link>
        </div>
      )}
      <ul aria-live="polite" className="my-3 text-sm">
        {result.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-4 text-sm underline">
        <Link href="/settings/assignment-rules">Routing</Link>
        <Link href="/settings/approval-processes">Approvals</Link>
        <Link href="/settings/currencies">Currencies</Link>
        <Link href="/settings/org-structure">Team structure</Link>
      </div>
    </section>
  );
}
