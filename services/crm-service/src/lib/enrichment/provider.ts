/**
 * Enrichment providers.
 *
 * The engine used to call Clearbit and Apollo inline, which meant the only way
 * to exercise it was to hold a real API key. Now the vendor call sits behind one
 * small interface and the engine is provider-agnostic:
 *
 *   EnrichmentProvider.enrich(input) -> EnrichmentResult | null
 *
 * Three implementations ship here:
 *   stub      deterministic, offline, no key. Used by tests and by demos, and it
 *             is only ever selected explicitly (ENRICHMENT_PROVIDER=stub), never
 *             as a silent fallback: fake firmographics in a live tenant would be
 *             worse than no enrichment at all.
 *   clearbit  company/account firmographics.
 *   apollo    contact/person data.
 *
 * With no provider configured the engine records a SKIPPED job that says why,
 * instead of pretending the request was accepted and dropping it.
 */

import { createHttpClient } from '@nexus/service-utils';

export type EnrichmentEntity = 'contact' | 'account';

export interface EnrichmentInput {
  entity: EnrichmentEntity;
  email?: string;
  company?: string;
  name?: string;
  website?: string;
}

export interface EnrichmentResult {
  company?: string;
  industry?: string;
  employees?: number;
  revenue?: number;
  linkedin?: string;
  website?: string;
  phone?: string;
  city?: string;
  country?: string;
  description?: string;
  /** 0..1 — how sure the provider is. Stored on the job. */
  confidence: number;
}

export interface EnrichmentProvider {
  readonly name: string;
  /** False when this provider has nothing to say about the entity type. */
  supports(entity: EnrichmentEntity): boolean;
  enrich(input: EnrichmentInput): Promise<EnrichmentResult | null>;
}

/**
 * Deterministic, offline provider.
 *
 * Values are derived from the input, so a test can assert exact strings and a
 * demo shows the same thing twice. `failOn` lets a test drive the failure path
 * without a network.
 */
export class StubEnrichmentProvider implements EnrichmentProvider {
  readonly name = 'stub';

  constructor(private readonly options: { failOn?: EnrichmentEntity } = {}) {}

  supports(): boolean {
    return true;
  }

  async enrich(input: EnrichmentInput): Promise<EnrichmentResult | null> {
    if (this.options.failOn === input.entity) {
      throw new Error(`stub provider configured to fail for ${input.entity}`);
    }
    const seed = (input.email ?? input.website ?? input.company ?? input.name ?? 'unknown')
      .toLowerCase()
      .trim();
    const domain = seed.includes('@') ? seed.split('@')[1] : seed.replace(/^https?:\/\//, '').split('/')[0];
    const company = input.company ?? domain?.split('.')[0] ?? 'Unknown';
    // Only echo a website when the seed actually looked like a domain. A
    // company NAME is not a domain, and "https://nile logistics" is worse than
    // no website at all: it looks real to every reader of the record.
    const looksLikeDomain = !!domain && !/\s/.test(domain) && domain.includes('.');

    if (input.entity === 'account') {
      return {
        company,
        industry: 'Software',
        employees: 120,
        revenue: 12_000_000,
        website: looksLikeDomain ? `https://${domain}` : undefined,
        description: `Stub firmographics for ${company}`,
        confidence: 0.9,
      };
    }
    return {
      company,
      linkedin: `https://www.linkedin.com/company/${company.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      phone: '+15550100',
      city: 'Cairo',
      country: 'Egypt',
      confidence: 0.8,
    };
  }
}

export class ClearbitProvider implements EnrichmentProvider {
  readonly name = 'clearbit';

  constructor(private readonly apiKey: string) {}

  supports(entity: EnrichmentEntity): boolean {
    return entity === 'account';
  }

  async enrich(input: EnrichmentInput): Promise<EnrichmentResult | null> {
    const domain = (input.website ?? input.company ?? '')
      .replace(/^https?:\/\//, '')
      .split('/')[0];
    if (!domain) return null;

    const client = createHttpClient({
      baseURL: 'https://company.clearbit.com',
      headers: { Authorization: `Bearer ${this.apiKey}` },
      timeoutMs: 8_000,
      maxRetries: 2,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30_000 },
    });

    const data = await client.get<{
      name?: string;
      category?: { industry?: string };
      metrics?: { employees?: number; annualRevenue?: number };
      domain?: string;
      description?: string;
    }>(`/v2/companies/find?domain=${encodeURIComponent(domain)}`);

    return {
      company: data.name,
      industry: data.category?.industry,
      employees: data.metrics?.employees,
      revenue: data.metrics?.annualRevenue,
      website: data.domain ? `https://${data.domain}` : undefined,
      description: data.description,
      confidence: 0.9,
    };
  }
}

export class ApolloProvider implements EnrichmentProvider {
  readonly name = 'apollo';

  constructor(private readonly apiKey: string) {}

  supports(entity: EnrichmentEntity): boolean {
    return entity === 'contact';
  }

  async enrich(input: EnrichmentInput): Promise<EnrichmentResult | null> {
    if (!input.email) return null;

    const client = createHttpClient({
      baseURL: 'https://api.apollo.io',
      headers: { 'X-Api-Key': this.apiKey, 'Content-Type': 'application/json' },
      timeoutMs: 8_000,
      maxRetries: 2,
      circuitBreaker: { failureThreshold: 5, resetTimeoutMs: 30_000 },
    });

    const data = await client.post<{
      person?: {
        organization?: { name?: string; industry?: string; estimated_num_employees?: number };
        linkedin_url?: string;
        city?: string;
        country?: string;
      };
    }>('/v1/people/match', { email: input.email });

    const person = data.person;
    if (!person) return null;
    return {
      company: person.organization?.name,
      industry: person.organization?.industry,
      employees: person.organization?.estimated_num_employees,
      linkedin: person.linkedin_url,
      city: person.city,
      country: person.country,
      confidence: 0.85,
    };
  }
}

/**
 * Routes each entity type to whichever real provider can answer it, so the
 * engine does not need to know that contacts come from Apollo and companies from
 * Clearbit.
 */
export class CompositeEnrichmentProvider implements EnrichmentProvider {
  readonly name: string;

  constructor(private readonly providers: EnrichmentProvider[]) {
    this.name = providers.map((p) => p.name).join('+');
  }

  supports(entity: EnrichmentEntity): boolean {
    return this.providers.some((provider) => provider.supports(entity));
  }

  async enrich(input: EnrichmentInput): Promise<EnrichmentResult | null> {
    for (const provider of this.providers) {
      if (!provider.supports(input.entity)) continue;
      const result = await provider.enrich(input);
      if (result) return result;
    }
    return null;
  }
}

export interface ResolvedProvider {
  provider: EnrichmentProvider | null;
  /** Why no provider is configured, for the job's error message. */
  reason?: string;
}

/**
 * Build the provider from the environment.
 *
 * `ENRICHMENT_PROVIDER=stub` wins over any key, so a test environment can never
 * accidentally hit a live vendor. Otherwise real providers are used when their
 * keys exist. Nothing configured means no provider: the caller records a
 * SKIPPED job rather than inventing data.
 */
export function resolveEnrichmentProvider(env: NodeJS.ProcessEnv = process.env): ResolvedProvider {
  const explicit = (env.ENRICHMENT_PROVIDER ?? '').trim().toLowerCase();

  if (explicit === 'stub') {
    return { provider: new StubEnrichmentProvider() };
  }

  const providers: EnrichmentProvider[] = [];
  if (env.CLEARBIT_API_KEY) providers.push(new ClearbitProvider(env.CLEARBIT_API_KEY));
  if (env.APOLLO_API_KEY) providers.push(new ApolloProvider(env.APOLLO_API_KEY));

  if (providers.length === 0) {
    return {
      provider: null,
      reason: explicit
        ? `unknown ENRICHMENT_PROVIDER "${explicit}" and no provider key configured`
        : 'no enrichment provider configured (set CLEARBIT_API_KEY or APOLLO_API_KEY)',
    };
  }

  return { provider: providers.length === 1 ? providers[0]! : new CompositeEnrichmentProvider(providers) };
}
