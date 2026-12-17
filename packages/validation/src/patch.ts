import { z } from 'zod';

/**
 * A PATCH must leave omitted fields alone. Zod 4 evaluates defaults even inside
 * optional fields. Remove only the create-time defaults at the top level so
 * nested data and validation rules for submitted fields stay intact.
 */
export function patchSchema<Shape extends z.core.$ZodLooseShape, Config extends z.core.$ZodObjectConfig>(
  schema: z.ZodObject<Shape, Config>,
) {
  const fields = Object.fromEntries(Object.entries(schema.shape).map(([key, field]) => [
    key, field instanceof z.ZodDefault ? field.unwrap() : field,
  ])) as { [K in keyof Shape]: Shape[K] extends z.ZodDefault<infer Inner> ? Inner : Shape[K] };
  return schema.extend(fields).partial();
}
