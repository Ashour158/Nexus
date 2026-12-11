/**
 * What a background sweep reports, as a value the caller cannot mistake for an
 * empty answer.
 *
 * The failure this exists for, proved twice in one night in two different
 * services: a sweep whose per-row work is wrapped in `catch` returns a count of
 * zero when it could not do its work, and a count of zero is exactly what a quiet
 * night looks like. The scheduler then records a healthy run, and the only trace
 * is a log line nobody reads.
 *
 * So a sweep does not return a number. It returns a {@link SweepOutcome} whose
 * `status` has three values and is DERIVED from what the sweep could prove about
 * itself, not chosen by it:
 *
 *   - `DEGRADED`: a capability it needs did not answer, or a row it read could not
 *     be processed. "I could not see" is a finding, not an empty result.
 *   - `BREACHES`: it looked, and found work.
 *   - `CLEAN`: it looked, its capabilities all answered, and it found nothing.
 *
 * The structural rule is that `CLEAN` requires a positive proof of reach. A run
 * that asserted no capability cannot finish CLEAN, because a sweep that has not
 * demonstrated it can read its own table has not demonstrated that the table is
 * empty. That is the difference between "nothing was due" and "I was not allowed
 * to look", and it is enforced here rather than by a log level.
 */
export type SweepStatus = 'CLEAN' | 'BREACHES' | 'DEGRADED';

/** One thing the sweep must be able to do, checked before it reads anything. */
export interface SweepCapability {
  /** What was checked, in words a reader of the alert can act on. */
  readonly name: string;
  readonly ok: boolean;
  /** Why it failed. Required reading when `ok` is false. */
  readonly detail?: string;
}

export interface SweepOutcome {
  /** Derived, never set by hand. See the rule above. */
  readonly status: SweepStatus;
  /** What the sweep read under: the role, the tenant scope, or both. */
  readonly scope: string;
  /** Rows the sweep read. */
  readonly read: number;
  /** Rows that required action and got it. */
  readonly findings: number;
  /** Rows that could not be read, checked or written. Non-zero implies DEGRADED. */
  readonly failures: number;
  readonly capabilities: readonly SweepCapability[];
  /** Free text for the operator: the first failure detail, or a note. */
  readonly detail?: string;
}

/** True only when the sweep both looked and found nothing. */
export function isClean(outcome: SweepOutcome): boolean {
  return outcome.status === 'CLEAN';
}

/**
 * A sweep in progress. Use it as:
 *
 *     const run = SweepRun.begin('cross-tenant:nexus_sweeper');
 *     run.require('UPDATE on RecordState.slaBreached', await canWrite());
 *     const rows = await read();
 *     run.read(rows.length);
 *     for (const row of rows) { ... run.finding() ... run.failure(1, reason) }
 *     const outcome = run.finish();
 *
 * `finish()` derives the status. There is deliberately no `setStatus`.
 */
export class SweepRun {
  private readonly capabilities: SweepCapability[] = [];
  private readCount = 0;
  private findingCount = 0;
  private failureCount = 0;
  private detailText: string | undefined;

  private constructor(private readonly scope: string) {}

  static begin(scope: string): SweepRun {
    if (typeof scope !== 'string' || scope.trim().length === 0) {
      throw new Error(
        'SweepRun.begin requires a scope (the role or tenant it reads under). A sweep that cannot name what it read under cannot report on it.'
      );
    }
    return new SweepRun(scope);
  }

  /** Assert something the sweep needs before it reads. */
  require(name: string, ok: boolean, detail?: string): this {
    this.capabilities.push({ name, ok, detail });
    if (!ok && this.detailText === undefined) {
      this.detailText = detail ? `${name}: ${detail}` : `${name} did not answer`;
    }
    return this;
  }

  /** Record how many rows were read, whatever they turned out to be. */
  read(count: number): this {
    this.readCount += Math.max(0, Math.trunc(count));
    return this;
  }

  /** Record rows that required action and got it. */
  finding(count = 1): this {
    this.findingCount += Math.max(0, Math.trunc(count));
    return this;
  }

  /** Record rows that could not be read, checked or written. */
  failure(count = 1, detail?: string): this {
    this.failureCount += Math.max(0, Math.trunc(count));
    if (detail && this.detailText === undefined) this.detailText = detail;
    return this;
  }

  note(detail: string): this {
    this.detailText ??= detail;
    return this;
  }

  finish(): SweepOutcome {
    const capabilities = [...this.capabilities];
    // A run that proved nothing about itself cannot claim a clean night.
    const reachProved = capabilities.length > 0 && capabilities.every((c) => c.ok);
    const status: SweepStatus =
      !reachProved || this.failureCount > 0
        ? 'DEGRADED'
        : this.findingCount > 0
          ? 'BREACHES'
          : 'CLEAN';
    return {
      status,
      scope: this.scope,
      read: this.readCount,
      findings: this.findingCount,
      failures: this.failureCount,
      capabilities,
      ...(this.detailText === undefined ? {} : { detail: this.detailText }),
    };
  }
}
