/**
 * Numbered-parameter accumulator.
 *
 * Report SQL is assembled from clauses but every value still travels as a bind
 * parameter — no value from a request ever reaches the statement text.
 */
export class SqlParams {
  private readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  get all(): unknown[] {
    return this.values;
  }
}

/** `first last`, falling back to the raw id when the user row is missing. */
export function ownerNameExpr(alias: string, idExpr: string): string {
  return `COALESCE(NULLIF(TRIM(COALESCE(${alias}."firstName", '') || ' ' || COALESCE(${alias}."lastName", '')), ''), ${idExpr})`;
}

/** Naive UTC "now", matching Prisma's timestamp(3)-without-time-zone columns. */
export const UTC_NOW = `(now() AT TIME ZONE 'UTC')`;
