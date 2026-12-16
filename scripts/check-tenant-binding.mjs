#!/usr/bin/env node
/**
 * Tenant-binding gate.
 *
 * Every service that owns a database must bind the tenant inside the
 * transaction that does the work, through one accessor. Today four states
 * exist: the Prisma extension (a WHERE-clause filter the database cannot
 * enforce), the scoped client (binds `app.current_tenant_id`, the setting the
 * policies read), both at once, and, in nine services, nothing at all.
 *
 * This gate makes the end state mechanical instead of a matter of review. It
 * asserts, for every service that is NOT in the allowlist:
 *
 *   A1  src does not import `createTenantPrismaExtension`
 *   A2  no service exports a raw or unscoped Prisma accessor
 *   A3  the HTTP entry seeds the scope (`enterTenantScope` or `tenantScopeMiddleware`)
 *   A4  every Kafka consumer file binds a tenant (`runWithTenant` /

 *       `runInTenantScope`) or carries the counted cross-tenant marker
 *   A8  a Kafka consumer file that reads `payload.tenantId` / `metadata.tenantId`
 *       binds the tenant itself: the framework binder reads the envelope only
 *   A5  a file that uses a raw query does not construct its own PrismaClient
 *   A6  the client is actually wrapped in createTenantScopedClient
 *   A7  the cross-tenant client is constructed only in a declared file
 *
 * The allowlist is a debt register, not a permission. Every entry names the
 * class the service was in and what converting it means, so the next person
 * does not have to re-derive the census. It can only shrink: an entry whose
 * service no longer exists fails the gate, and a service that is neither
 * converted nor allowlisted fails the gate, so a new service cannot arrive
 * unconverted and a stale entry cannot outlive its service.
 *
 * There is one escape from A4 and A5 and it is deliberately loud: a line
 * `tenant-binding: cross-tenant <reason>` in the file. The gate counts those
 * markers and prints the count on every run, so an escape that grows is visible
 * in CI output rather than silent in a diff.
 *
 * Usage:
 *   node scripts/check-tenant-binding.mjs            # human-readable report
 *   node scripts/check-tenant-binding.mjs --check    # exit 1 on any violation
 *   node scripts/check-tenant-binding.mjs --list     # print the allowlist
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const ALLOWLIST = 'scripts/tenant-binding-allowlist.json';
const MARKER = /tenant-binding:\s*cross-tenant\s+(.+)/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.turbo', '.next']);
const TEST_FILE = /(\.test\.|\.spec\.|__tests__|\/test\/|\/tests\/)/;

const argv = new Set(process.argv.slice(2));
const check = argv.has('--check');
const list = argv.has('--list');

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts') || entry.endsWith('.mjs') || entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

function loadAllowlist() {
  const path = join(ROOT, ALLOWLIST);
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`Fail: ${ALLOWLIST} is not valid JSON: ${err.message}`);
    process.exit(1);
  }
  const services = parsed.services ?? parsed;
  const problems = [];
  const markers = parsed.markers ?? { baseline: 0 };
  const launchDate = typeof parsed.launchDate === 'string' ? parsed.launchDate : null;
  if (!Number.isInteger(markers.baseline) || markers.baseline < 0) {
    problems.push('markers.baseline must be a non-negative integer');
  }
  for (const [name, entry] of Object.entries(services)) {
    if (!entry || typeof entry !== 'object') {
      problems.push(`${name}: entry must be an object with class, reason and converting`);
      continue;
    }
    if (!['A', 'B', 'C', 'D', 'E'].includes(entry.class)) {
      problems.push(`${name}: class must be one of A, B, C, D, E (got ${JSON.stringify(entry.class)})`);
    }
    for (const field of ['reason', 'converting']) {
      const value = entry[field];
      if (typeof value !== 'string' || value.trim().length < 12 || /^todo/i.test(value.trim())) {
        problems.push(`${name}: ${field} must be a real sentence, not a placeholder`);
      }
    }
  }
  if (problems.length > 0) {
    console.error(`Fail: ${ALLOWLIST} has ${problems.length} malformed entr${problems.length === 1 ? 'y' : 'ies'}:`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error('An allowlist entry is a decision, so it has to say what the decision was.');
    process.exit(1);
  }
  return { services, markers, launchDate };
}

function serviceNames() {
  const root = join(ROOT, 'services');
  const names = [];
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    if (!statSync(dir).isDirectory()) continue;
    if (!existsSync(join(dir, 'package.json'))) continue;
    names.push(entry);
  }
  return names.sort();
}

function sourceFiles(service) {
  const dir = join(ROOT, 'services', service, 'src');
  return walk(dir).filter((file) => !TEST_FILE.test(relative(ROOT, file)));
}

function markers(files) {
  const found = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const line of source.split('\n')) {
      const match = MARKER.exec(line);
      if (match) found.push({ file: relative(ROOT, file), reason: match[1].trim() });
    }
  }
  return found;
}

/** A1: the ORM extension is the mechanism this gate exists to retire. */
function a1Extension(files) {
  // Match the import, not the name. A file that mentions the old extension in a
  // comment explaining what it replaced is not using it, and a check that fires on
  // prose teaches the next person to delete the explanation.
  const IMPORTS_EXTENSION = /import[^;]*\bcreateTenantPrismaExtension\b[^;]*from/;
  return files
    .filter((file) => IMPORTS_EXTENSION.test(readFileSync(file, 'utf8')))
    .map((file) => relative(ROOT, file));
}

/**
 * A2: a raw accessor, exported or held locally.
 *
 * Exported was too narrow. `blueprint-service` does not export one: it holds
 * `const rawPrisma` and hands it to its SLA poller, which is the same escape with
 * a smaller blast radius and no name a reviewer would search for. In this
 * codebase `rawPrisma` and `unscopedPrisma` mean exactly one thing, so both
 * shapes are caught: an export named for it, and an identifier using it.
 */
function a2RawAccessor(files) {
  const hits = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!source.includes('PrismaClient')) continue;
    const exported = /export\s+(?:async\s+)?(?:function|const)\s+(?:get)?(?:raw|unscoped)[A-Za-z]*\b/i;
    const held = /\b(?:raw|unscoped)Prisma\b/;
    if (exported.test(source) || held.test(source)) hits.push(relative(ROOT, file));
  }
  return hits;
}

/** A6: the client must actually be the scoped one, not merely free of the extension. */
function a6Wrapped(files) {
  const wrapped = files.some((file) => readFileSync(file, 'utf8').includes('createTenantScopedClient'));
  return wrapped ? [] : ['no file under src calls createTenantScopedClient'];
}

/**
 * A7: the cross-tenant client is constructed in one named place per sweep, and
 * the list is the thing a reviewer reads.
 *
 * A sweeper client carries no tenant, so every query through it succeeds
 * unscoped. Confining construction to a list means a new escape is a new line in
 * this array, visible in a diff, rather than a call site nobody noticed.
 */
const CROSS_TENANT_CONSTRUCTION_SITES = [
  'services/blueprint-service/src/workers/sla-poller.ts',
  'services/approval-service/src/services/escalation.worker.ts',
  // comm-service's two sweeps: the outbox drain and the sequence-step advance.
  // Each declares SELECT on one table (CommOutbox, SequenceEnrollment) and reads
  // only to find which tenants have work.
  'services/comm-service/src/lib/outbox.poller.ts',
  'services/comm-service/src/lib/sequence.poller.ts',
  // The step runner has to find the step executions that are due, and a tenant-scoped
  // query cannot ask that question because a worker has no tenant bound. It reads the
  // due ids and their owning tenant as nexus_sweeper, then does every read and write
  // that follows inside that tenant's scope on the application role, so this is the one
  // place in the service that may build a cross-tenant client.
  'services/cadence-service/src/workers/step-runner.ts',
  // Billing's subscription sweep: one SELECT of the distinct tenant id as the
  // sweeper role, then every read and write inside that tenant's scope through
  // the tenant-scoped client. The reason is recorded in the allowlist JSON under
  // markers.raises, next to the baseline it raised.
  'services/billing-service/src/workers/subscription-sweep.ts',
];

function a7ConstructionSites(files) {
  // Match the call, not the name, for the same reason A1 matches the import: a
  // comment that names the accessor is documentation, not a construction site.
  const CONSTRUCTS = /\bcreateCrossTenantClient\s*\(/;
  const offenders = [];
  for (const file of files) {
    const relativePath = relative(ROOT, file);
    if (!CONSTRUCTS.test(readFileSync(file, 'utf8'))) continue;
    if (CROSS_TENANT_CONSTRUCTION_SITES.includes(relativePath)) continue;
    offenders.push(relativePath);
  }
  return offenders;
}

/**
 * A3: without seeding, the scoped client throws on every request.
 *
 * The recognised calls are `enterTenantScope` and `tenantScopeMiddleware` inline, and
 * `requestTenantScopeHook()` - the shared hook in packages/service-utils/src/tenant-scope.ts that
 * does the same thing plus the internal-route source, and is proved once by a route-level test
 * instead of five times by five copies.
 *
 * Every entry candidate is read, not the first one that exists. `index.ts` is
 * often a bootstrap that calls `buildServer()` in `server.ts`, and that is where
 * the hook lives: crm-service seeds at src/server.ts:148-155 and its index.ts is
 * thirteen lines that start the process. Reading only the first file reported
 * "does not seed the tenant scope" for a service that does, which is a false
 * positive on the check that decides whether the fleet is allowed to leave the
 * register at all.
 *
 * A service with no entry file at all is still skipped rather than failed: it is
 * not a service that forgot to seed, it is a service shaped differently, and
 * that shape is A6's business.
 */
function a3Seeding(service) {
  const candidates = ['index.ts', 'server.ts', 'app.ts']
    .map((name) => join(ROOT, 'services', service, 'src', name))
    .filter((file) => existsSync(file));
  if (candidates.length === 0) return { skipped: true, ok: true, file: null };
  for (const file of candidates) {
    if (/enterTenantScope|tenantScopeMiddleware|requestTenantScopeHook/.test(readFileSync(file, 'utf8'))) {
      return { skipped: false, ok: true, file: relative(ROOT, file) };
    }
  }
  // Name every entry that was read, so the failure says where the check looked.
  return { skipped: false, ok: false, file: candidates.map((f) => relative(ROOT, f)).join(', ') };
}

/**
 * A4: a consumer that does not bind a tenant reads and writes unscoped.
 *
 * A consumer may bind directly with `runInTenantScope`, or call a helper exported
 * from a file in the same service that does. The indirection is allowed because
 * one helper used by every handler beats four copies of the same wrapper, and it
 * is bounded to one level: the helper is resolved by reading two files, not by
 * following a chain. The call has to be a CALL, so a file that defines a binder
 * and never invokes it still fails, which is the "declared and nothing reads it"
 * shape this gate exists to catch.
 */
/**
 * The binders a service exports: files that call a tenant-binding helper and
 * export functions, so a consumer file can bind by calling one of them.
 *
 * `runWithTenant` is the helper #119 introduced: it enters BOTH scopes
 * (tenant-scope for Prisma, request-context for alsStore), so a file that calls
 * it binds the tenant just as well as a bare `runInTenantScope` call.
 */
function serviceBinders(files) {
  const binders = new Set();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    // runWithTenant is the helper #119 introduced: it enters BOTH scopes
    // (tenant-scope for Prisma, request-context for alsStore). A binder that
    // calls it binds the tenant just as well as a bare runInTenantScope call.
    if (!/run(?:InTenantScope|WithTenant)\s*\(/.test(source)) continue;
    for (const match of source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)) binders.add(match[1]);
    for (const match of source.matchAll(/export\s+const\s+(\w+)\s*=/g)) binders.add(match[1]);
  }
  return binders;
}

function callsABinder(binders, source) {
  return [...binders].some((name) => new RegExp(`(?<!function )\\b${name}\\s*\\(`).test(source));
}

const IS_CONSUMER =
  /\.consumer\s*\(|createConsumer|consumer\.subscribe\s*\(|EachMessage\s*Payload|EachMessageHandler/;

function a4Consumers(files) {
  const binders = serviceBinders(files);
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!IS_CONSUMER.test(source)) continue;
    if (/run(InTenantScope|WithTenant)\s*\(|runCrossTenant/.test(source)) continue;
    if (callsABinder(binders, source)) continue;
    if (MARKER.test(source)) continue;
    offenders.push(relative(ROOT, file));
  }
  return offenders;
}

/**
 * A8: a consumer that reads the tenant from the payload must bind it itself.
 *
 * NexusConsumer binds `runWithTenant(event.tenantId, ...)` around every handler,
 * and it reads the ENVELOPE only. A handler that resolves
 * `event.tenantId ?? payload.tenantId ?? metadata.tenantId` therefore looks
 * covered while an event carrying its tenant inside the payload runs with
 * nothing in scope: the tenant-scoped client throws on the first query, and a
 * handler with a try/catch around its body swallows that throw and reports
 * success. The service stays healthy and the work never happens.
 *
 * A4 cannot see this. It asks "does the file call a binder", so a consumer that
 * binds nothing fails it - but a consumer that reads the payload and calls a
 * binder from the envelope is indistinguishable from one that binds correctly.
 * This assertion is about the SOURCE the handler reads, matched against the
 * source the binder reads.
 */
function a8ConsumerTenantSource(files) {
  const binders = serviceBinders(files);
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!IS_CONSUMER.test(source)) continue;
    // Code, not prose: the pattern is a property access, and a doc comment that
    // mentions it is not a handler that reads it. (This branch predates the
    // shared `codeOnly` helper, so the comment strip is local to A8.)
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    if (!/(payload|metadata)\s*\??\.\s*tenantId/.test(code)) continue;
    if (/run(InTenantScope|WithTenant)\s*\(|runCrossTenant/.test(source)) continue;
    if (callsABinder(binders, source)) continue;
    if (MARKER.test(source)) continue;
    offenders.push(relative(ROOT, file));
  }
  return offenders;
}

/**
 * Strip comments and string literals, so a check reads code rather than prose.
 *
 * A5 used to test the raw file text, so a doc comment that names the raw-query
 * API failed a file that issues no raw query at all - and the cheapest way out
 * of that red is to delete the explanation, which is the opposite of what a gate
 * should teach. A1's own comment already says a check that fires on prose
 * teaches the next person to delete the explanation; this makes A5 obey it.
 *
 * Strings go too, not only comments: a query is not assembled in a literal that
 * A5 is looking for, and leaving string contents in place would let a
 * comment-shaped string re-enable the false positive. What survives is code,
 * which is what both halves of A5 are about.
 */
function codeOnly(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i += 1;
      while (i < n) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** A5: a raw query on a directly-constructed client escapes the binding. */
function a5RawQueries(files) {
  const offenders = [];
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    // The marker is a comment, so it is matched on the raw text; the two
    // patterns below are matched on code, because that is what they are about.
    if (MARKER.test(raw)) continue;
    const source = codeOnly(raw);
    if (!/\$queryRaw|\$executeRaw/.test(source)) continue;
    if (!/new PrismaClient\s*\(/.test(source)) continue;
    offenders.push(relative(ROOT, file));
  }
  return offenders;
}

function census(service) {
  const files = sourceFiles(service);
  const seeding = a3Seeding(service);
  return {
    service,
    deprecated: existsSync(join(ROOT, 'services', service, 'DEPRECATED.md')),
    hasPrisma: existsSync(join(ROOT, 'services', service, 'prisma', 'schema.prisma')),
    a1: a1Extension(files),
    a2: a2RawAccessor(files),
    a3: seeding,
    a4: a4Consumers(files),
    a8: a8ConsumerTenantSource(files),
    a5: a5RawQueries(files),
    a6: a6Wrapped(files),
    markers: markers(files),
  };
}

const { services: allowlist, markers: markerPolicy, launchDate } = loadAllowlist();
const services = serviceNames();
const results = services.map(census);

if (argv.has('--table')) {
  // One command, one table. Every column is derived from the file text, so a
  // disagreement is a row rather than a range. "hand-written" is a file that
  // both mentions tenantId and issues a query: that is where a predicate is
  // doing the scoping instead of the database.
  const QUERY = /\.(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)\(|\$queryRaw|\$executeRaw/;
  console.log(`${'SERVICE'.padEnd(26)}${'EXT'.padStart(4)}${'KEEPER'.padStart(7)}${'PRISMA'.padStart(7)}${'HANDWRITTEN'.padStart(12)}  CLASS`);
  let totalHand = 0;
  const keeperSet = new Set();
  const rows = [];
  for (const name of services) {
    const files = sourceFiles(name);
    const texts = files.map((file) => readFileSync(file, 'utf8'));
    const ext = texts.filter((t) => t.includes('createTenantPrismaExtension')).length;
    const keeper = texts.filter((t) => t.includes('createTenantScopedClient')).length;
    const prisma = texts.filter((t) => /new PrismaClient|\.(findMany|findFirst|findUnique|create|update|upsert|delete|count|aggregate|groupBy)\(/.test(t)).length;
    const hand = texts.filter((t) => t.includes('tenantId') && QUERY.test(t)).length;
    totalHand += hand;
    if (keeper > 0) keeperSet.add(name);
    rows.push({ name, ext, keeper, prisma, hand });
  }
  for (const row of rows) {
    const cls = allowlist[row.name]?.class ?? (row.ext > 0 ? 'A' : row.prisma > 0 ? 'C' : '-');
    const label = allowlist[row.name] ? cls : row.prisma > 0 ? 'done' : cls;
    console.log(`${row.name.padEnd(26)}${String(row.ext).padStart(4)}${String(row.keeper).padStart(7)}${String(row.prisma).padStart(7)}${String(row.hand).padStart(12)}  ${label}`);
  }
  const inKeeper = rows.filter((r) => keeperSet.has(r.name)).reduce((sum, r) => sum + r.hand, 0);
  console.log('');
  console.log(`files with a hand-written tenantId predicate and a query: ${totalHand}`);
  console.log(`of those, inside a service that calls the keeper (${[...keeperSet].sort().join(', ')}): ${inKeeper}`);
  console.log(`share of the fail-open surface inside keeper services: ${Math.round((inKeeper / totalHand) * 100)}%`);
  console.log('');
  console.log('Definitions: non-test .ts under services/<svc>/src; EXT = imports createTenantPrismaExtension;');
  console.log('KEEPER = calls createTenantScopedClient; PRISMA = constructs or calls a Prisma client;');
  console.log('HANDWRITTEN = mentions tenantId AND issues a model or raw query.');
  process.exit(0);
}

if (argv.has('--census')) {
  // The derivation, not the number. Every service in the repository lands in
  // exactly one bucket and the buckets close: total = deprecated + noDatabase +
  // converted + register. A headline count that cannot be re-derived from this
  // output is a count of mentions, not a result.
  const convertedNames = [];
  const registerByClass = {};
  for (const result of results) {
    if (result.deprecated) continue;
    if (!result.hasPrisma && !Object.prototype.hasOwnProperty.call(allowlist, result.service)) continue;
    if (Object.prototype.hasOwnProperty.call(allowlist, result.service)) {
      const cls = allowlist[result.service].class;
      (registerByClass[cls] ??= []).push(result.service);
      continue;
    }
    convertedNames.push(result.service);
  }
  const deprecated = results.filter((r) => r.deprecated).map((r) => r.service);
  const noDb = results.filter((r) => !r.deprecated && !r.hasPrisma && !Object.prototype.hasOwnProperty.call(allowlist, r.service)).map((r) => r.service);
  const total = results.length;
  console.log(`Tenant-binding census. ${total} service(s) in services/.`);
  console.log('');
  console.log(`  decommissioned, excluded (${deprecated.length}): ${deprecated.join(', ')}`);
  console.log(`  no database, excluded     (${noDb.length}): ${noDb.join(', ')}`);
  console.log(`  already converted         (${convertedNames.length}): ${convertedNames.join(', ') || 'none'}`);
  console.log('');
  const classMeaning = {
    A: 'extension only, client swap',
    B: 'both mechanisms, delete one',
    C: 'no mechanism, add the binding',
    D: 'no Prisma (ClickHouse, Redis)',
    E: 'cross-tenant by design, role path',
  };
  let registerTotal = 0;
  for (const cls of Object.keys(registerByClass).sort()) {
    const names = registerByClass[cls].sort();
    registerTotal += names.length;
    console.log(`  class ${cls} (${names.length}) ${classMeaning[cls]}:`);
    console.log(`    ${names.join(', ')}`);
  }
  console.log('');
  console.log(`  needs work: ${registerTotal}`);
  console.log(
    `  closes: ${total} = ${deprecated.length} decommissioned + ${noDb.length} no database + ${convertedNames.length} converted + ${registerTotal} needing work`
  );
  const prismaSwap = (registerByClass.A?.length ?? 0) + (registerByClass.B?.length ?? 0) + (registerByClass.C?.length ?? 0);
  console.log(
    `  of the ${registerTotal} needing work: ${prismaSwap} are a Prisma client swap (classes A, B, C), ` +
      `${registerByClass.D?.length ?? 0} hold tenant data outside Prisma, ${registerByClass.E?.length ?? 0} are cross-tenant readers needing a role`
  );
  process.exit(0);
}

if (list) {
  const entries = Object.entries(allowlist).sort(([a], [b]) => a.localeCompare(b));
  console.log(`Tenant-binding allowlist: ${entries.length} service(s), none of them converted.`);
  for (const [name, entry] of entries) {
    console.log(`\n${name}  [class ${entry.class}]`);
    console.log(`  why:       ${entry.reason}`);
    console.log(`  converting: ${entry.converting}`);
  }
  process.exit(0);
}

const problems = [];
const converted = [];
const stillAllowlisted = [];

const noDatabase = [];
const outOfPath = new Set();

// A service is out of the path when no deploy manifest lists it. A DEPRECATED.md
// records what the team decided; the manifests record what a deployer would
// apply, and on 2026-12-15 deals-service was still generated by the ArgoCD
// application set while its DEPRECATED.md said do not deploy. The manifest set is
// read from the tree, so a manifest added later is covered without anyone
// remembering to extend a list here.
const DEPLOY_MANIFEST_ROOTS = ['infrastructure/k8s', 'infrastructure/helm'];

function deployManifests() {
  const files = [];
  for (const entry of readdirSync(ROOT)) {
    if (/^docker-compose.*\.ya?ml$/.test(entry)) files.push(entry);
  }
  const walkManifests = (rel) => {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs)) {
      const childRel = `${rel}/${entry}`;
      if (statSync(join(ROOT, childRel)).isDirectory()) walkManifests(childRel);
      else if (/\.ya?ml$/.test(entry)) files.push(childRel);
    }
  };
  for (const root of DEPLOY_MANIFEST_ROOTS) walkManifests(root);
  return files;
}

// A commented-out block deploys nothing: the compose files keep the retired
// services' blocks as comments, and matching raw text would read those as live.
const stripComments = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

const manifestText = new Map(
  deployManifests().map((rel) => [rel, stripComments(readFileSync(join(ROOT, rel), 'utf8'))])
);

// Listing means defining: a compose service key, an ApplicationSet element, a
// workload or Service named for it, or a helm chart directory named for it. A
// mention is not a listing, which is why this does not substring-match: the
// retired services still appear as a commented compose block, as a database
// Secret called nexus-deals-db, and as an HPA that targets a workload nobody
// deploys. None of those deploys the service.
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function manifestsListing(service) {
  const bare = service.replace(/-service$/, '');
  const name = escapeRe(service);
  const patterns = [
    new RegExp(`^\\s{2}${name}:\\s*$`, 'm'),
    new RegExp(`^\\s*-\\s*service:\\s*${name}\\s*$`, 'm'),
    new RegExp(`^\\s*name:\\s*${name}\\s*$`, 'm'),
  ];
  const chartPrefix = `infrastructure/helm/nexus-${bare}/`;
  return [...manifestText]
    .filter(([rel, text]) => rel.startsWith(chartPrefix) || patterns.some((re) => re.test(text)))
    .map(([rel]) => rel);
}

for (const result of results) {
  if (result.deprecated) {
    const listed = manifestsListing(result.service);
    if (listed.length === 0) {
      // Counted, not hidden.
      outOfPath.add(result.service);
      continue;
    }
    // Still deployed, so it still owns a boundary to bind: fall through and hold
    // it to the same assertions as any other live service.
    problems.push(
      `${result.service} is marked deprecated but a deploy manifest still lists it (${listed.join(', ')}); remove the manifest or the deprecation`
    );
  }
  const inAllowlist = Object.prototype.hasOwnProperty.call(allowlist, result.service);
  // A service with no Prisma schema and no allowlist entry owns no database, so
  // there is no session to bind. Counted out loud rather than skipped silently,
  // because a service that gains a database must not arrive here unexamined.
  if (!result.hasPrisma && !inAllowlist) {
    noDatabase.push(result.service);
    continue;
  }
  const violations = [
    ...result.a1.map((f) => ['A1', `imports createTenantPrismaExtension`, f]),
    ...result.a2.map((f) => ['A2', `exports a raw/unscoped Prisma accessor`, f]),
    ...(result.a3.ok ? [] : [['A3', `HTTP entry does not seed the tenant scope`, result.a3.file]]),
    ...result.a4.map((f) => ['A4', `Kafka consumer does not bind a tenant`, f]),
    ...result.a8.map((f) => ['A8', `Kafka consumer reads the tenant from the payload but binds nothing`, f]),
    ...result.a5.map((f) => ['A5', `raw query on a directly-constructed client`, f]),
    ...result.a6.map((f) => ['A6', `Prisma client is not wrapped in createTenantScopedClient (${f})`, null]),
  ];
  if (inAllowlist) {
    stillAllowlisted.push({ service: result.service, violations: violations.length, class: allowlist[result.service].class });
    // An allowlisted service that is already clean is a conversion waiting to
    // be recorded. Fail so the list shrinks rather than lingering.
    // Class D and E entries are converted by a different mechanism (a ClickHouse
    // predicate, a Redis room key, a role-bound policy), so these five assertions
    // do not measure them and a clean result here is not a finished conversion.
    const measured = !['D', 'E'].includes(allowlist[result.service].class);
    if (measured && violations.length === 0) {
      problems.push(`${result.service} is allowlisted but already satisfies every assertion; delete its entry`);
    }
    continue;
  }
  if (violations.length === 0) {
    converted.push(result.service);
    continue;
  }
  for (const [id, description, file] of violations) {
    problems.push(`${result.service}: ${id} ${description}${file ? ` (${file})` : ''}`);
  }
}

// A7 is fleet-wide and independent of the allowlist: a cross-tenant client
// constructed anywhere but a declared site is an escape that no allowlist entry
// describes, so it is checked for every service, converted or not.
for (const result of results) {
  for (const file of a7ConstructionSites(sourceFiles(result.service))) {
    problems.push(`${result.service}: A7 constructs a cross-tenant client outside the declared construction sites (${file})`);
  }
}

// Anti-rot: an entry whose service is gone is a lie about the fleet.
for (const name of Object.keys(allowlist)) {
  if (!services.includes(name)) {
    problems.push(`${name} is in the allowlist but services/${name} does not exist; delete its entry`);
  }
}

// Anti-rot, second half: every entry carries the reason it is debt and the day it
// became debt.
//
// The register arrived with the gate on 2026-12-11 and named ten services in the
// same commit, so none of them was added to hide a violation. That is better than
// nothing and it is not enough: an entry with no date is an entry nobody can
// judge, because "we will get to it" has no age. A reason says what the debt is;
// a date says how long it has been carried, and which commit declared it, so the
// next reader can go and read that decision rather than trusting a summary.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
for (const [name, entry] of Object.entries(allowlist)) {
  if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
    problems.push(`${name} is in the allowlist with no reason; an entry that does not say why it is debt cannot be judged`);
  }
  if (typeof entry.added !== 'string' || !ISO_DATE.test(entry.added)) {
    problems.push(`${name} is in the allowlist with no added date (yyyy-mm-dd); an entry with no age is a list of things nobody is going to fix`);
  } else if (entry.added > new Date().toISOString().slice(0, 10)) {
    problems.push(`${name} is in the allowlist with an added date in the future (${entry.added})`);
  }
  if (typeof entry.added_in !== 'string' || !/^[0-9a-f]{7,40}$/.test(entry.added_in)) {
    problems.push(`${name} is in the allowlist with no added_in commit, so the decision that declared it cannot be read`);
  }
  if (typeof entry.owner !== 'string' || entry.owner.trim().length === 0) {
    problems.push(`${name} is in the allowlist with no owner; an entry nobody owns is an entry nobody closes`);
  }
}

// The launch date, as a mirror rather than a timer.
//
// The ten were written down on 2026-12-11 with a reason each, and the launch date
// arrived with them still in the file, because nobody had been made responsible for
// closing them before it. Failing every build after the date would be a nuisance
// that gets the step switched off; naming the entries that outlived it is the thing
// a reader can act on. So this prints, and does not fail.
const launch = typeof launchDate === 'string' ? launchDate : null;
const today = new Date().toISOString().slice(0, 10);
if (launch && today > launch) {
  const open = Object.entries(allowlist);
  if (open.length > 0) {
    console.log('');
    console.log(`tenant-binding debt still open after the launch date (${launch}):`);
    for (const [name, entry] of open.sort(([a], [b]) => a.localeCompare(b))) {
      console.log(
        `  - ${name}  [class ${entry.class}]  owner: ${entry.owner ?? 'none'}  ` +
          `declared ${entry.added ?? 'undated'} in ${entry.added_in ?? 'unknown'}`
      );
    }
    console.log('');
  }
}

const markerCount = results.reduce((sum, result) => sum + result.markers.length, 0);
// The marker is the one self-declared escape in this gate. A printed count that
// nothing bounds is a badge, not a gate: growth is visible but not blocked. So
// the count is recorded and may only fall. Adding a marker without recording it
// fails, and removing one without lowering the baseline fails too, so the gain
// is recorded rather than quietly absorbed.
if (markerCount > markerPolicy.baseline) {
  problems.push(
    `the cross-tenant marker count rose from ${markerPolicy.baseline} to ${markerCount}; ` +
      `a new escape must be recorded in ${ALLOWLIST} under markers.baseline, or removed`
  );
}
if (markerCount < markerPolicy.baseline) {
  problems.push(
    `the cross-tenant marker count fell from ${markerPolicy.baseline} to ${markerCount}; ` +
      `lower markers.baseline so the reduction is recorded rather than absorbed`
  );
}
const withPrisma = results.filter((result) => result.hasPrisma).length;

const deprecatedCount = results.filter((result) => result.deprecated).length;
console.log(
  `Tenant-binding gate: ${services.length} service(s), ${withPrisma} with a Prisma schema, ` +
    `${deprecatedCount} deprecated, ${outOfPath.size} of them in no deploy manifest, ` +
    `${noDatabase.length} with no database` +
    `${noDatabase.length > 0 ? ` (${noDatabase.join(', ')})` : ''}.`
);
const protectedServices = results.filter((result) => !outOfPath.has(result.service) && (result.hasPrisma || Object.prototype.hasOwnProperty.call(allowlist, result.service))).length;
console.log(`  protected:   ${protectedServices} (owns a database, live)`);
console.log(`  converted:   ${converted.length}`);
console.log(`  allowlisted: ${stillAllowlisted.length}`);
console.log(`  violations:  ${problems.length}`);
console.log(`  cross-tenant markers: ${markerCount} (baseline ${markerPolicy.baseline}, may only fall)`);

const byAssertion = {};
for (const result of results) {
  if (Object.prototype.hasOwnProperty.call(allowlist, result.service)) continue;
  if (outOfPath.has(result.service)) continue;
  if (!result.hasPrisma) continue;
  for (const id of ['a1', 'a2', 'a4', 'a5', 'a6', 'a8']) {
    if (result[id].length > 0) byAssertion[id.toUpperCase()] = (byAssertion[id.toUpperCase()] ?? 0) + result[id].length;
  }
  if (!result.a3.ok) byAssertion.A3 = (byAssertion.A3 ?? 0) + 1;
}
if (Object.keys(byAssertion).length > 0) {
  console.log(`  by assertion: ${Object.entries(byAssertion).map(([id, n]) => `${id}=${n}`).join(' ')}`);
}
if (markerCount > 0) {
  for (const result of results) {
    for (const marker of result.markers) {
      console.log(`  marker: ${result.service} ${marker.file} — ${marker.reason}`);
    }
  }
}

for (const problem of problems) console.log(`\nFAIL  ${problem}`);

if (check && problems.length > 0) {
  console.error(
    '\nFail: bind the tenant with createTenantScopedClient from @nexus/service-utils/tenant-scope, seed it with enterTenantScope on the request path and runInTenantScope on consumers, and move the service\'s database from role-only to policies in the same change.'
  );
  process.exit(1);
}
process.exit(0);
