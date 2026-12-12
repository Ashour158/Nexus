import { getPrisma, getPinClient } from './src/prisma.js';
import { createTenantScopedClient } from '@nexus/service-utils';
import { createTicketsService } from './src/services/tickets.service.js';

const producer: any = { publish: async () => {} };
const base = getPrisma();
const scoped = createTenantScopedClient(base as any) as any;
const pin = getPinClient();
const tickets = createTicketsService(scoped, producer, pin);

const flagged = await tickets.evaluateSlaBreaches();
console.log('FLAGGED', flagged);
process.exit(0);
