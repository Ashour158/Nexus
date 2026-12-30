import { readFileSync } from 'node:fs';
import { z } from 'zod';

const name = z.string().regex(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/);
const declaration = z.object({
  type: name,
  context: z.enum(['identity', 'platform', 'customer', 'revenue', 'automation', 'engagement',
    'service', 'content', 'intelligence', 'agents']),
  topics: z.array(z.string().regex(/^[\w.-]+$/)).nonempty(),
  version: z.literal(1),
  payload: z.enum(['envelope', 'typed']),
  drainConsumer: z.string().regex(/^[a-z-]+-service$/).optional(),
  webhook: z.literal(true).optional(),
}).strict();
export const registry = z.array(declaration).nonempty().parse(
  JSON.parse(readFileSync(new URL('./registry.json', import.meta.url), 'utf8'))
);
if (new Set(registry.map((r) => r.type)).size !== registry.length) throw new Error('Duplicate event declaration');
export const WireEventType = z.enum(registry.map((r) => r.type));

// Docker service builds copy packages/ but not repository tooling. Generate
// the package projection from these same declarations; CI compares it byte for byte.
export function renderRegistry() {
  const entries = registry.map(({type, topics, version, payload, context}) =>
    `  '${type}': { type: '${type}', topics: ${JSON.stringify(topics)}, version: ${version}, payload: '${payload}', canonical: '${context}.${type}.v${version}' },`);
  const webhook = registry.filter((r) => r.webhook).map((r) => r.type);
  return `// Generated from contracts/events/registry.json by scripts/check-event-contracts.mjs.
import { z } from 'zod';

export const EVENT_CONTRACTS = {
${entries.join('\n')}
} as const;

export type KnownEventType = keyof typeof EVENT_CONTRACTS;
export const EVENT_TYPES = Object.keys(EVENT_CONTRACTS) as KnownEventType[];
export const WireEventType = z.enum(EVENT_TYPES as [KnownEventType, ...KnownEventType[]]);
export const WebhookEventType = z.enum(${JSON.stringify(webhook)});
type Canonical = (typeof EVENT_CONTRACTS)[KnownEventType]['canonical'];
export const NexusEventType = z.enum(
  Object.values(EVENT_CONTRACTS).map((entry) => entry.canonical) as [Canonical, ...Canonical[]]
);
export type NexusEventType = z.infer<typeof NexusEventType>;
`;
}
