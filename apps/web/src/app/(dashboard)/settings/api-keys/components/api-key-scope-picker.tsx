'use client';

import { API_TOKEN_SCOPES } from '@/hooks/use-api-keys';

/**
 * Scope picker over the scopes the public API actually enforces.
 *
 * The list is the service's catalogue, not free text: a token with a scope no
 * route checks is a promise the API cannot keep, and a token with no scope is
 * refused at creation. Read and write are separate grants on purpose, so a
 * write-only integration cannot scrape data.
 */

const DESCRIPTIONS: Record<string, string> = {
  'quotes:read': 'Read quotes',
  'quotes:write': 'Create and update draft quotes',
  'invoices:read': 'Read invoices',
  'invoices:write': 'Create and update draft invoices',
  'products:read': 'Read the product and price list',
  'webhooks:read': 'See webhook subscriptions and deliveries',
  'webhooks:write': 'Manage subscriptions and replay deliveries',
};

export function ApiKeyScopePicker({
  selected,
  onToggle,
}: {
  selected: string[];
  onToggle: (scope: string) => void;
}) {
  return (
    <div className="space-y-2">
      {API_TOKEN_SCOPES.map((scope) => (
        <label
          key={scope}
          className="flex cursor-pointer items-start gap-3 rounded-lg border border-outline-variant px-3 py-2 hover:bg-surface-container-highest"
        >
          <input
            type="checkbox"
            checked={selected.includes(scope)}
            onChange={() => onToggle(scope)}
            className="mt-0.5 h-4 w-4"
          />
          <span>
            <span className="block font-mono text-xs text-on-surface">{scope}</span>
            <span className="block text-xs text-on-surface-variant">{scope.startsWith('webhooks:') ? DESCRIPTIONS[scope]
                : DESCRIPTIONS[scope] ? `Legacy API · ${DESCRIPTIONS[scope]}`
                : `Public v1 · ${scope.endsWith(':write') ? 'Write' : 'Read'} ${scope.split(':').at(-2)?.replaceAll('-', ' ')}`}</span>
          </span>
        </label>
      ))}
      <p className="text-xs text-on-surface-variant">
        At least one scope is required. Wildcards are refused by the API.
      </p>
    </div>
  );
}
