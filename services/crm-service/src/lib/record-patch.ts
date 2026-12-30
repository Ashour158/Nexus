// Import receipts restore intentionally cleared fields as null. Keep the regular
// patch validators for all supplied values and relationships.
import { z } from 'zod';
import { UpdateDealSchema, UpdateAccountSchema, UpdateContactSchema, UpdateLeadSchema } from '@nexus/validation';

export const RecordAccountPatch = UpdateAccountSchema.extend({
  email: UpdateAccountSchema.shape.email.nullable(),
  phone: UpdateAccountSchema.shape.phone.nullable(),
  legalName: UpdateAccountSchema.shape.legalName.nullable(),
  tradeName: UpdateAccountSchema.shape.tradeName.nullable(),
  subIndustry: UpdateAccountSchema.shape.subIndustry.nullable(),
  country: UpdateAccountSchema.shape.country.nullable(),
  city: UpdateAccountSchema.shape.city.nullable(),
  address: UpdateAccountSchema.shape.address.nullable(),
  zipCode: UpdateAccountSchema.shape.zipCode.nullable(),
  annualRevenue: UpdateAccountSchema.shape.annualRevenue.nullable(),
  employeeCount: UpdateAccountSchema.shape.employeeCount.nullable(),
  description: UpdateAccountSchema.shape.description.nullable(),
  website: UpdateAccountSchema.shape.website.nullable(),
  industry: UpdateAccountSchema.shape.industry.nullable(),
});

export const RecordContactPatch = UpdateContactSchema.extend({
  email: UpdateContactSchema.shape.email.nullable(),
  phone: UpdateContactSchema.shape.phone.nullable(),
});

// Imported staff can have opaque IDs. Both direct and reviewed deal
// changes verify new owners against Auth after parsing the shape.
const staffId = z.string().max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const RecordDealPatch = UpdateDealSchema.extend({ ownerId: staffId.optional() });

export const RecordLeadPatch = UpdateLeadSchema.extend({
  ownerId: staffId.optional(),
  email: UpdateLeadSchema.shape.email.nullable(),
  phone: UpdateLeadSchema.shape.phone.nullable(),
  company: UpdateLeadSchema.shape.company.nullable(),
  jobTitle: UpdateLeadSchema.shape.jobTitle.nullable(),
});
