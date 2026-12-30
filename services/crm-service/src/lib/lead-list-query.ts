import { LeadListQuerySchema } from '@nexus/validation';
import { z } from 'zod';

export const leadListQuery = (userId: string) => LeadListQuerySchema.extend({
  // Imported staff can select their own signed identifier without relaxing assignment checks.
  ownerId: LeadListQuerySchema.shape.ownerId.or(z.literal(userId)),
  archived: z.enum(['true', 'false']).optional(),
  sla: z.enum(['true', 'false']).optional(),
  queue: z.enum(['unassigned', 'overdue']).optional(),
});
