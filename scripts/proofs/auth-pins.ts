import { PrismaClient } from '../../node_modules/.prisma/auth-client/index.js';
import { createAuthPrisma } from './src/prisma.js';
import { withAuthEmail } from './src/lib/email-scope.js';
import { runWithTenant } from '@nexus/service-utils/request-context';

const prisma = createAuthPrisma();
const pin = new PrismaClient({ datasources: { db: { url: process.env.AUTH_DATABASE_URL } } }) as any;

// 1. the login lookup: no tenant known, the email is the credential
const found = await withAuthEmail(pin, 'ann@acme.test', (tx: any) =>
  tx.user.findFirst({ where: { email: 'ann@acme.test' }, select: { id: true, tenantId: true, email: true } })
);
console.log('PIN_LOOKUP', JSON.stringify(found));

// 2. with that tenant bound, the scoped client sees that tenant and only it
const own = await runWithTenant('t-a', () => (prisma as any).user.findMany({ select: { id: true, email: true } }));
console.log('SCOPED_t-a', JSON.stringify(own));
const crossTenant = await runWithTenant('t-b', () =>
  (prisma as any).user.findFirst({ where: { email: 'ann@acme.test' }, select: { id: true } })
);
console.log('CROSS_TENANT_LOOKUP_FROM_t-b', JSON.stringify(crossTenant));
process.exit(0);
