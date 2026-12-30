import { z } from 'zod';
import { CreateAccountSchema, CreateContactSchema } from '@nexus/validation';

// Staff imports may preserve a previous key. Opaque Desk accounts remain renewal-only.
// Membership, sharing and account existence are enforced in CRM.
const importedId = z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const AccountFormSchema = CreateAccountSchema.extend({ ownerId: importedId });
export const ContactFormSchema = CreateContactSchema.extend({ ownerId: importedId });
