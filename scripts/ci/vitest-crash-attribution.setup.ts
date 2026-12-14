/**
 * Names the test file that is running, and the memory it is running in, on stderr.
 *
 * WHY. A native abort inside a worker - the Prisma query engine panicking at
 * query-engine-node-api/src/engine.rs:74:45 is the one that has cost two Tests runs -
 * kills the whole vitest process. Vitest prints a line for each file it FINISHES, so the
 * log names the last file that completed and never the one in flight, and the run has to
 * be repeated with --no-file-parallelism to attribute it by hand.
 *
 * This prints before each test, synchronously to fd 2, so the line survives an abort that
 * runs no exit hook and is not buffered away with the process.
 *
 * WHAT IT SHOWS THAT MATTERS: rss and heapUsed separately. A native allocation failure
 * and a JavaScript heap exhaustion are different faults with different fixes, and a run
 * that dies with rss in the gigabytes and heapUsed flat is the first, not the second.
 *
 * LIMITATION, stated rather than hidden: this runs before each TEST, so a crash during
 * module import - which is exactly where a PrismaClient is constructed - prints nothing
 * for the crashing file, and the last line is the previous test. Combined with
 * `--no-file-parallelism` the bound becomes exact, because files then run one at a time
 * and the crash lands on the file after the last line printed.
 *
 * Cost: two numbers and a path per test, written synchronously. It is noise in a local run
 * and worth it in CI, which is where the abort happens.
 */
import { writeSync } from 'node:fs';
import { beforeEach } from 'vitest';

beforeEach((ctx: any) => {
  const file: string =
    ctx?.task?.file?.name ?? ctx?.task?.suite?.file?.name ?? ctx?.task?.name ?? 'unknown';
  const mem = process.memoryUsage();
  const rss = Math.round(mem.rss / 1e6);
  const heap = Math.round(mem.heapUsed / 1e6);
  writeSync(2, `[vitest] RUNNING ${file} rss=${rss}MB heap=${heap}MB\n`);
});
