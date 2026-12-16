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
 *   A9  a many-write goes through the scoped client, or names the tenant itself
 *   A10 no array-form `$transaction` on the scoped client: it is not one transaction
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
import { join, relative as nativeRelative, sep } from 'node:path';

// Service registries and source/test patterns use repository paths on every OS.
const relative = (from, to) => nativeRelative(from, to).split(sep).join('/');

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
  // Empty on purpose, and it should stay that way. Every sweep now asks
  // nexus_active_tenants() which tenants have work and then reads and writes inside
  // each tenant's scope; the last caller of createCrossTenantClient was blueprint's
  // SLA poller, converted on 2026-12-16, and the helper was deleted with it.
  //
  // The list and the check stay as a tripwire rather than being removed: an empty
  // allowlist means any construction at all is a violation, which is the answer we
  // want if someone reintroduces a cross-tenant client. If that is ever the right
  // call, it is a line here, in a diff, with the reason next to it - not a call site
  // nobody noticed.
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
      const stop = end === -1 ? n : end + 2;
      // Keep the line count: a gate that reports line 105 of a file whose 105th
      // line is something else sends the reader to the wrong place.
      out += source.slice(i, stop).replace(/[^\n]/g, '');
      i = stop;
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

/**
 * A9: a many-write through a client that is not the tenant-scoped one.
 *
 * A1-A8 police how the client is built. This one asks what the statement does
 * with it, because a many-write is where a missing tenant stops being an error
 * and becomes a success: `updateMany({ where: { status: 'open' } })` with no
 * tenant bound matches nothing under the policies and returns `{ count: 0 }`,
 * so the caller believes it worked and the row it meant to change never moved.
 *
 * The unit is the call site, not the file. A site passes when its receiver
 * resolves to `createTenantScopedClient`, or when the statement itself names
 * `tenantId`. A receiver this cannot resolve is reported with what it could not
 * resolve rather than guessed either way: a false red on a safe site teaches the
 * next person to widen the register, and a register nobody believes is a gate
 * that has been switched off.
 *
 * Resolution follows the client out of the file, because that is where the
 * answer usually is: a service that takes `prisma: CrmPrisma` as a parameter and
 * is handed `scopedPrisma` by its server is safe, and nothing in the file says
 * so. So a parameter is resolved through its call sites, an imported accessor
 * through the module that exports it, and `ctx.prisma` through the argument the
 * server passes to `buildContext`.
 */
const MANY_WRITE_METHODS = 'updateMany|deleteMany|createMany|createManyAndReturn|updateManyAndReturn';
const MANY_WRITE_CALL = new RegExp(
  `((?:[A-Za-z_$][\\w$]*\\s*\\.\\s*)+)([A-Za-z_$][\\w$]*)\\s*\\.\\s*(${MANY_WRITE_METHODS})\\s*\\(`,
  'g'
);
const RAW_WRITE_CALL = /([A-Za-z_$][\w$]*)\s*\.\s*(\$executeRaw(?:Unsafe)?)\s*[(`]/g;
const MANY_WRITE_REGISTER = 'scripts/tenant-binding-many-writes.json';
const CLIENT_TYPE = /(Prisma|Client|Db\b|Database)/;

const trace = [];
const sourceCache = new Map();
// Import specifiers live inside string literals, which codeOnly blanks, so the
// module graph is read from the raw text and everything else from the code.
const rawCache = new Map();
function rawSource(file) {
  if (!rawCache.has(file)) rawCache.set(file, readFileSync(file, 'utf8'));
  return rawCache.get(file);
}
function serviceSources(service) {
  if (!sourceCache.has(service)) {
    const map = new Map();
    for (const file of sourceFiles(service)) map.set(file, codeOnly(readFileSync(file, 'utf8')));
    sourceCache.set(service, map);
  }
  return sourceCache.get(service);
}

/** Text from an opening bracket through its match, so a predicate is read from
 *  the statement and not from the rest of the function. */
function bracketText(source, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    const c = source[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, i + 1);
    }
  }
  return source.slice(openIndex);
}

function lineAt(source, index) {
  return source.slice(0, index).split('\n').length;
}

function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let current = '';
  for (const c of text) {
    if (c === '(' || c === '[' || c === '{' || c === '<') depth += 1;
    else if (c === ')' || c === ']' || c === '}' || c === '>') depth -= 1;
    if (c === ',' && depth === 0) {
      out.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim()) out.push(current);
  return out.map((s) => s.trim());
}

function localBindings(code) {
  const map = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*([^;\n]+)/g;
  let m;
  while ((m = re.exec(code))) {
    const name = m[1];
    const rhs = m[2].trim().replace(/\s+as\s+[^=;]+$/, '').trim();
    if (/createTenantScopedClient\s*\(/.test(rhs) || /create[A-Za-z]*Scoped[A-Za-z]*\s*\(/.test(rhs))
      map.set(name, { kind: 'scoped', how: `const ${name} = ${/create[A-Za-z]*Scoped[A-Za-z]*|createTenantScopedClient/.exec(rhs)[0]}(...)` });
    else if (/createCrossTenantClient\s*\(/.test(rhs)) map.set(name, { kind: 'cross', how: `const ${name} = createCrossTenantClient(...)` });
    else if (/new\s+PrismaClient\s*\(/.test(rhs)) map.set(name, { kind: 'raw', how: `const ${name} = new PrismaClient(...)` });
    else if (/^[A-Za-z_$][\w$]*\s*\(/.test(rhs)) map.set(name, { factory: rhs });
    else if (/^[A-Za-z_$][\w$]*$/.test(rhs) && rhs !== name) map.set(name, { alias: rhs });
  }
  return map;
}

function fieldAssignments(code) {
  const map = new Map();
  const re = /this\.([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g;
  let m;
  while ((m = re.exec(code))) map.set(m[1], m[2].trim());
  return map;
}

function namedImports(code) {
  const out = [];
  const re = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g;
  let m;
  while ((m = re.exec(code))) {
    for (const part of m[1].split(',')) {
      const bits = part.trim().split(/\s+as\s+/);
      const imported = bits[0].trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(imported)) continue;
      out.push({ local: (bits[1] ?? bits[0]).trim(), imported, from: m[2] });
    }
  }
  return out;
}

function declaredFunctions(code) {
  const fns = [];
  const decl = /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)/g;
  const arrow = /\b(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>/g;
  // A class method holds the client too, and `this.prisma` in a method body is
  // the field, not a parameter, so the method's parameters are what a call site
  // has to answer for.
  const method = /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*(?::\s*[^{]+)?\{/gm;
  let m;
  while ((m = decl.exec(code))) fns.push({ name: m[1], params: parseParams(m[2]), index: m.index });
  while ((m = arrow.exec(code))) fns.push({ name: m[1], params: parseParams(m[2]), index: m.index });
  while ((m = method.exec(code))) {
    if (['if', 'for', 'while', 'switch', 'catch', 'function', 'constructor'].includes(m[1])) continue;
    fns.push({ name: m[1], params: parseParams(m[2]), index: m.index });
  }
  return fns;
}

function parseParams(text) {
  return splitTopLevel(text)
    .filter(Boolean)
    .map((p) => {
      const name = p.split(':')[0].split('=')[0].trim().replace(/^\.\.\./, '');
      const afterColon = p.includes(':') ? p.slice(p.indexOf(':') + 1).trim() : '';
      const eq = afterColon.indexOf('=');
      return {
        name,
        type: eq === -1 ? afterColon : afterColon.slice(0, eq).trim(),
        fallback: eq === -1 ? null : afterColon.slice(eq + 1).trim(),
      };
    });
}

function resolveModuleFile(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = join(fromFile, '..', spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), base.replace(/\.js$/, '.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * A service often builds its client in a factory of its own
 * (`createFinancePrisma()`), so the answer to "is this the scoped client" is the
 * factory's body, not its name. Reading the body is the only way to tell: two
 * services can name their factory the same way and return different clients.
 */
function resolveFactory(service, file, expression, depth, seen) {
  const name = /^([A-Za-z_$][\w$]*)\s*\(/.exec(expression.trim())?.[1];
  if (!name) return { kind: 'unresolved', why: `\`${expression}\` is not a call this gate can follow` };
  const code = serviceSources(service).get(file) ?? codeOnly(readFileSync(file, 'utf8'));
  const imported = namedImports(rawSource(file)).find((entry) => entry.local === name);
  const moduleFile = imported ? resolveModuleFile(file, imported.from) : file;
  if (!moduleFile) return { kind: 'unresolved', why: `\`${name}\` is imported from \`${imported.from}\`, outside the service` };
  const moduleCode = codeOnly(readFileSync(moduleFile, 'utf8'));
  const declaration = new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*=)`).exec(moduleCode);
  if (!declaration) return { kind: 'unresolved', why: `\`${name}\` is not declared in ${relative(ROOT, moduleFile)}` };
  const body = moduleCode.slice(declaration.index, declaration.index + 4000);
  if (/createTenantScopedClient\s*\(|create[A-Za-z]*Scoped[A-Za-z]*\s*\(/.test(body)) {
    return { kind: 'scoped', how: `${name}(...) returns createTenantScopedClient(...)` };
  }
  // A factory that builds its client with the service's own scoped-constructing
  // helper is the scoped client one hop further out: prisma.ts keeps
  // `const scope = (base) => createTenantScopedClient(base)` and getPrisma()
  // returns `scope(base)`, so reading only getPrisma's body would call a scoped
  // client opaque. Checked before the PrismaClient test, because that getter also
  // constructs the base client it then wraps.
  const helper = [...localBindings(moduleCode)]
    .filter(([, bound]) => bound.kind === 'scoped')
    .map(([bindingName]) => bindingName)
    .find((bindingName) => new RegExp(`\\b${bindingName}\\s*\\(`).test(body));
  if (helper) {
    return { kind: 'scoped', how: `${name}(...) builds its client with ${helper}(...), which is the scoped client` };
  }
  if (/new\s+PrismaClient\s*\(/.test(body)) return { kind: 'raw', how: `${name}(...) builds a PrismaClient with no tenant bound` };
  // `function getPrisma() { return scopedPrisma; }` is a factory whose answer is
  // one line down, so read the return rather than calling the service opaque.
  const returned = /\breturn\s+([A-Za-z_$][\w$.]*)\s*;/.exec(body);
  if (returned && !/^create/.test(returned[1])) {
    const inner = resolveExpr(service, moduleFile, returned[1], depth + 1, seen);
    if (inner.kind !== 'unresolved') return { ...inner, how: `${name}(...) returns ${returned[1]}, which is ${inner.how}` };
  }
  if (/createCrossTenantClient\s*\(/.test(body)) return { kind: 'cross', how: `${name}(...) returns a cross-tenant client` };
  return { kind: 'unresolved', why: `${name}(...) in ${relative(ROOT, moduleFile)} neither binds a tenant nor builds a client this gate can name` };
}

/**
 * Resolve a client expression to the constructor that made it.
 * Returns { kind: 'scoped' | 'cross' | 'raw' | 'unresolved', how, why }.
 */
function resolveExpr(service, file, expr, depth = 0, seen = new Set(), at = -1) {
  const text = expr
    .trim()
    // A call-site argument list can hand us a parameter declaration when the
    // only match is the declaration itself; its default is the expression.
    .replace(/^[A-Za-z_$][\w$]*\s*:\s*[^=]+=\s*/, '')
    .replace(/^await\s+/, '')
    .replace(/\s+as\s+[\w$.<>\[\]|\s]+$/, '')
    .replace(/^\((.*)\)$/s, '$1')
    .trim();
  if (depth > 8) return { kind: 'unresolved', why: `gave up after ${depth} hops at \`${text}\`` };

  if (/createTenantScopedClient\s*\(/.test(text)) return { kind: 'scoped', how: 'createTenantScopedClient(...)' };
  // A service may wrap the shared keeper in its own factory; the name is the
  // only thing that says so, and `createScoped<Thing>Prisma` is that convention.
  if (/create[A-Za-z]*Scoped[A-Za-z]*\s*\(/.test(text)) return { kind: 'scoped', how: `${/create[A-Za-z]*Scoped[A-Za-z]*/.exec(text)[0]}(...)` };
  const factoryCall = /^([A-Za-z_$][\w$]*)\s*\(/.exec(text);
  if (factoryCall) return resolveFactory(service, file, text, depth, seen);
  if (/createCrossTenantClient\s*\(/.test(text)) return { kind: 'cross', how: 'createCrossTenantClient(...)' };
  if (/new\s+PrismaClient\s*\(/.test(text)) return { kind: 'raw', how: 'new PrismaClient(...)' };

  const sources = serviceSources(service);
  const code = sources.get(file) ?? codeOnly(readFileSync(file, 'utf8'));

  // The cycle key carries the enclosing declaration: two functions in one file
  // may each take a client called `prisma`, and a key on the name alone called
  // the second one a cycle and stopped a safe site short.
  // A name bound in this file to the scoped client IS the scoped client, and
  // answering that before any cycle bookkeeping stops a long chain (service ->
  // route -> entry -> scoped client -> back into a route) from being reported as
  // a cycle when one hop of it is the answer.
  const direct = localBindings(code).get(text);
  if (direct && direct.kind) return { kind: direct.kind, how: direct.how };

  const key = `${file}#${at}#${text}`;
  if (process.env.A9_TRACE) trace.push(`${relative(ROOT, file)}@${at}#${text}`);
  if (seen.has(key)) {
    const chain = process.env.A9_TRACE ? `: ${trace.slice(-6).join(' -> ')}` : '';
    return { kind: 'unresolved', why: `cycle resolving \`${text}\`${chain}` };
  }
  seen.add(key);

  // `this.prisma`, `this.scoped`, ...
  const thisField = /^this\.([A-Za-z_$][\w$]*)$/.exec(text);
  if (thisField) {
    const assigned = fieldAssignments(code).get(thisField[1]);
    if (!assigned) return { kind: 'unresolved', why: `\`this.${thisField[1]}\` is never assigned in ${relative(ROOT, file)}` };
    return resolveExpr(service, file, assigned, depth + 1, seen, at);
  }

  // `ctx.prisma`, `deps.prisma`, ...
  const member = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/.exec(text);
  if (member) {
    const [, root] = member;
    const bindings = localBindings(code);
    if (bindings.has(root)) {
      const resolved = resolveExpr(service, file, root, depth + 1, seen, at);
      return resolved.kind === 'unresolved' ? resolved : resolved;
    }
    if (root === 'ctx') {
      // The GraphQL context is built by the server: resolve the argument it passes.
      const call = /buildContext\s*\(([^)]*)\)/.exec([...sources.values()].join('\n'));
      if (!call) return { kind: 'unresolved', why: 'no buildContext(...) call in the service to resolve ctx from' };
      for (const [otherFile, otherCode] of sources) {
        const hit = /buildContext\s*\(([^)]*)\)/.exec(otherCode);
        if (!hit || /export\s+function\s+buildContext/.test(otherCode)) continue;
        return resolveExpr(service, otherFile, hit[1], depth + 1, seen);
      }
      return { kind: 'unresolved', why: 'ctx is used but the service never calls buildContext(...)' };
    }
    return { kind: 'unresolved', why: `\`${text}\` is not a client this gate can follow` };
  }

  const name = /^[A-Za-z_$][\w$]*$/.exec(text) ? text : null;
  if (!name) return { kind: 'unresolved', why: `\`${text}\` is not a name or a known constructor` };

  const bindings = localBindings(code);
  const bound = bindings.get(name);
  if (bound) {
    if (bound.kind) return { kind: bound.kind, how: bound.how };
    if (bound.factory) return resolveFactory(service, file, bound.factory, depth, seen);
    return resolveExpr(service, file, bound.alias, depth + 1, seen, at);
  }

  const imported = namedImports(rawSource(file)).find((entry) => entry.local === name);
  if (imported) {
    const moduleFile = resolveModuleFile(file, imported.from);
    if (!moduleFile) return { kind: 'unresolved', why: `\`${name}\` is imported from \`${imported.from}\`, outside the service` };
    const moduleCode = codeOnly(readFileSync(moduleFile, 'utf8'));
    const exported = new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${imported.imported}\\s*(?::[^=\\n]+)?=\\s*([^;\\n]+)`).exec(moduleCode);
    if (!exported) return { kind: 'unresolved', why: `\`${name}\` is imported from ${relative(ROOT, moduleFile)}, which does not bind it` };
    return resolveExpr(service, moduleFile, exported[1], depth + 1, seen);
  }

  // A `$transaction(async (tx) => ...)` callback inherits the client that opened
  // the transaction, so the receiver is that client's kind.
  const txn = new RegExp(`([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)\\s*\\.\\s*\\$transaction\\(\\s*(?:async\\s*)?\\(?\\s*${name.replace(/\$/g, '\\$')}\\b`).exec(code);
  if (txn) {
    const resolved = resolveExpr(service, file, txn[1], depth + 1, seen);
    return resolved.kind === 'unresolved' ? resolved : { ...resolved, how: `${name} is the $transaction callback on ${resolved.how}` };
  }

  // A parameter: follow it to the call sites, which is where the client is
  // chosen. Only this file's declarations are considered, because a name that is
  // free here is not the parameter of a function somewhere else in the service,
  // and treating it as one is how a resolver talks itself into a cycle.
  // The declaration that holds this reference, not the first one in the file
  // that happens to use the same parameter name: `handle(prisma)` called from
  // inside `start(prisma)` refers to start's parameter, and picking handle's
  // made the resolver follow the name in a circle.
  const candidates = declaredFunctions(code).filter((candidate) => candidate.params.some((param) => param.name === name));
  // Innermost enclosing declaration that has this parameter, so a closure reads
  // the client from the function that built it rather than failing at the name.
  // The innermost declaration before this reference that has the parameter: that
  // is lexical scope, and it is what lets a closure read the client its parent
  // was handed instead of failing at the name.
  const local =
    candidates
      .filter((candidate) => candidate.index < at)
      .sort((a, b) => b.index - a.index)[0] ?? (candidates.length === 1 ? candidates[0] : null);
  if (local) {
    const index = local.params.findIndex((param) => param.name === name);
    return resolveCallSites(service, file, local, index, depth, seen);
  }

  return {
    kind: 'unresolved',
    why:
      candidates.length > 1
        ? `\`${name}\` is a parameter of ${candidates.length} declarations in ${relative(ROOT, file)} (${candidates.map((c) => c.name).join(', ')}) and no enclosing declaration before this point has it`
        : `\`${name}\` is not bound, imported or a parameter in ${relative(ROOT, file)}`,
  };
}

function resolveCallSites(service, file, fn, paramIndex, depth, seen) {
  const sources = serviceSources(service);
  const results = [];
  let calls = 0;
  const pattern = new RegExp(`\\b${fn.name}\\s*\\(`, 'g');
  for (const [otherFile, otherCode] of sources) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(otherCode))) {
      // A `function name(` declaration is not a call site, and reading one as a
      // call site is how a resolver talks itself into a cycle on the very name
      // it is trying to resolve. An arrow declaration never matches the call
      // pattern, so this is the only declaration that needs excluding.
      const before = otherCode.slice(Math.max(0, m.index - 60), m.index);
      if (/(?:^|[^\w$.])(?:export\s+)?(?:async\s+)?function\s+$/.test(before)) continue;
      if (/\bnew\s+$/.test(before)) continue;
      const open = m.index + m[0].length - 1;
      const args = splitTopLevel(bracketText(otherCode, open).slice(1, -1));
      // The argument is resolved in the scope of the function that makes the
      // call, so two call sites in one file are not mistaken for one another.
      const callAt = m.index;
      if (args.length <= paramIndex) {
        if (!fn.params[paramIndex].fallback) continue;
        calls += 1;
        results.push(resolveExpr(service, otherFile, fn.params[paramIndex].fallback, depth + 1, seen, callAt));
        continue;
      }
      calls += 1;
      results.push(resolveExpr(service, otherFile, args[paramIndex], depth + 1, seen, callAt));
    }
  }
  if (calls === 0) {
    return {
      kind: 'unresolved',
      why: `\`${fn.name}\` takes the client as a parameter and has no call site inside the service`,
    };
  }
  const bad = results.find((result) => result.kind === 'cross' || result.kind === 'raw');
  if (bad) return { ...bad, how: `${fn.name}(...) is called with a client that is ${bad.how}` };
  const unresolved = results.find((result) => result.kind === 'unresolved');
  if (unresolved) return unresolved;
  return { kind: 'scoped', how: `${fn.name}(...) is called with the scoped client at every call site` };
}

/** The declaration a call site sits in, so the resolver can tell two clients of
 *  the same name in one file apart. */
function enclosingChain(code, index) {
  const pattern = /\b(?:export\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][\w$]*)|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()|([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?(?:function|\())/g;
  const chain = [];
  let m;
  while ((m = pattern.exec(code)) && m.index < index) {
    const name = m[1] ?? m[2] ?? m[3];
    if (name && name !== chain[0]) chain.unshift(name);
  }
  return chain;
}

/** Every many-write call site in one service's source. */
function manyWriteSites(service) {
  const sites = [];
  for (const [file, code] of serviceSources(service)) {
    for (const [regex, raw] of [
      [MANY_WRITE_CALL, false],
      [RAW_WRITE_CALL, true],
    ]) {
      regex.lastIndex = 0;
      let m;
      while ((m = regex.exec(code))) {
        const receiver = raw ? m[1] : m[1].replace(/\s+/g, '').replace(/\.$/, '');
        const statement = raw ? m[2] : `${m[2]}.${m[3]}`;
        const open = code.indexOf('(', m.index + m[0].length - 1);
        const text = bracketText(code, open);
        sites.push({
          service,
          file: relative(ROOT, file),
          line: lineAt(code, m.index),
          at: m.index,
          receiver,
          statement,
          raw,
          text,
        });
      }
    }
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
}

function loadManyWriteRegister() {
  const path = join(ROOT, MANY_WRITE_REGISTER);
  if (!existsSync(path)) return { note: null, sites: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`Fail: ${MANY_WRITE_REGISTER} is not valid JSON: ${err.message}`);
    process.exit(1);
  }
  const entries = Array.isArray(parsed.sites) ? parsed.sites : [];
  const problems = [];
  for (const entry of entries) {
    for (const field of ['file', 'site', 'reason', 'owner', 'added', 'added_in']) {
      if (typeof entry[field] !== 'string' || entry[field].trim().length === 0) {
        problems.push(`${entry.file ?? '(no file)'} ${entry.site ?? '(no site)'}: missing ${field}`);
      }
    }
    if (typeof entry.reason === 'string' && entry.reason.trim().length < 20) {
      problems.push(`${entry.file} ${entry.site}: reason must say why the site is safe or which change fixes it`);
    }
  }
  if (problems.length > 0) {
    console.error(`Fail: ${MANY_WRITE_REGISTER} has ${problems.length} malformed entr${problems.length === 1 ? 'y' : 'ies'}:`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error('An entry is a debt with an owner, so it has to name the site, the reason and the person.');
    process.exit(1);
  }
  return { note: parsed.note ?? null, sites: entries };
}

/**
 * A9 runs over the services A1-A6 already measure: a service still in the
 * allowlist is unconverted, and its many-writes are the same debt that entry
 * describes. Counting them here as violations would fail the gate for work it
 * has already recorded, so they are counted out loud and not failed.
 */
function a9ManyWrites(services, allowlist, outOfPath) {
  const register = loadManyWriteRegister();
  const key = (file, statement, occurrence) => `${file}|${statement}|${occurrence}`;
  const registered = new Map(register.sites.map((entry) => [key(entry.file, entry.site, entry.occurrence ?? 1), entry]));
  const offenders = [];
  const problems = [];
  const counts = { measured: 0, scoped: 0, predicated: 0, registered: 0, failed: 0, unmeasured: 0 };
  const seenSites = new Set();
  const occurrences = new Map();

  for (const service of services) {
    if (!existsSync(join(ROOT, 'services', service, 'prisma', 'schema.prisma'))) continue;
    const sites = manyWriteSites(service);
    // Same population as A1-A6: a service with no deploy manifest is not
    // deployed, and a deprecated one is on its way out. Their many-writes are
    // counted out loud and not failed, so a service that comes back into the
    // path arrives measured rather than silently exempt.
    if (allowlist[service] || outOfPath.has(service)) {
      counts.unmeasured += sites.length;
      continue;
    }
    for (const site of sites) {
      counts.measured += 1;
      const resolution = resolveExpr(service, join(ROOT, site.file), site.receiver, 0, new Set(), site.at);
      if (process.env.A9_DEBUG === service) {
        console.log(`DBG ${site.file}:${site.line} ${site.receiver}.${site.statement} -> ${resolution.kind} (${resolution.why ?? resolution.how})`);
      }
      if (resolution.kind === 'scoped') {
        counts.scoped += 1;
        continue;
      }
      if (/\btenantId\b|\btenant_id\b/.test(site.text)) {
        counts.predicated += 1;
        continue;
      }
      // Numbered among the offenders, not among all sites, so a site that
      // becomes safe does not silently renumber its neighbours in the register.
      const occurrenceKey = `${site.file}|${site.statement}`;
      const occurrence = (occurrences.get(occurrenceKey) ?? 0) + 1;
      occurrences.set(occurrenceKey, occurrence);
      const id = key(site.file, site.statement, occurrence);
      seenSites.add(id);
      if (registered.has(id)) {
        counts.registered += 1;
        continue;
      }
      counts.failed += 1;
      offenders.push({ ...site, kind: resolution.kind, why: resolution.why ?? resolution.how });
    }
  }

  for (const offender of offenders) {
    const detail =
      offender.kind === 'unresolved'
        ? `client could not be resolved: ${offender.why}`
        : `client is ${offender.kind} (${offender.why})`;
    problems.push(
      `${offender.service}: A9 ${offender.file}:${offender.line} \`${offender.receiver}.${offender.statement}\` writes many rows with no tenant predicate and ${detail}`
    );
  }

  // The register is debt, so it may only shrink: an entry that no longer names
  // an offender is a claim about code that has changed, and leaving it would let
  // the file drift into a list of things that were true once.
  for (const entry of register.sites) {
    if (!seenSites.has(key(entry.file, entry.site, entry.occurrence ?? 1))) {
      problems.push(
        `${MANY_WRITE_REGISTER}: ${entry.file} \`${entry.site}\` is registered but no longer an offender; delete the entry so the list keeps meaning something`
      );
    }
  }

  return { problems, counts, offenders, register };
}

/**
 * A10: an array-form `$transaction` on the tenant-scoped client.
 *
 * `prisma.$transaction([prisma.a.create(...), prisma.b.update(...)])` reads as one
 * transaction and is not one on the scoped client: each delegate call opens and
 * commits its own transaction the moment it is called, and the array handed to
 * Prisma afterwards is rejected with "All elements of the array need to be Prisma
 * Client promises". Measured on a real database with a NOT NULL violation in the
 * second statement: the call threw and the first statement's row was still there,
 * so a caller that catches the error keeps the partial write.
 *
 * The callback form is the one that is atomic, so this refuses the array form
 * wherever the receiver resolves to the scoped client. A raw or cross-tenant
 * client is left alone: there the elements really are Prisma promises and the
 * batch really is one transaction.
 */
const ARRAY_TRANSACTION = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\.\s*\$transaction\s*\(\s*\[/g;

function arrayTransactionSites(service) {
  const sites = [];
  for (const [file, code] of serviceSources(service)) {
    ARRAY_TRANSACTION.lastIndex = 0;
    let m;
    while ((m = ARRAY_TRANSACTION.exec(code))) {
      sites.push({
        service,
        file: relative(ROOT, file),
        line: lineAt(code, m.index),
        receiver: m[1].replace(/\s+/g, ''),
        at: m.index,
      });
    }
  }
  return sites.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
}

function a10ArrayTransactions(services, allowlist, outOfPath) {
  const problems = [];
  const counts = { measured: 0, other: 0, scoped: 0, unresolved: 0 };
  for (const service of services) {
    if (!existsSync(join(ROOT, 'services', service, 'prisma', 'schema.prisma'))) continue;
    if (allowlist[service] || outOfPath.has(service)) continue;
    for (const site of arrayTransactionSites(service)) {
      counts.measured += 1;
      const resolution = resolveExpr(service, join(ROOT, site.file), site.receiver, 0, new Set(), site.at);
      if (resolution.kind === 'scoped') {
        counts.scoped += 1;
        problems.push(
          `${service}: A10 ${site.file}:${site.line} \`${site.receiver}.$transaction([...])\` runs on the tenant-scoped client, ` +
            `where each element commits on its own before the batch is rejected; use the callback form`
        );
        continue;
      }
      if (resolution.kind === 'unresolved') {
        counts.unresolved += 1;
        problems.push(
          `${service}: A10 ${site.file}:${site.line} \`${site.receiver}.$transaction([...])\` could not be resolved ` +
            `(${resolution.why}), so whether it is one transaction is unknown`
        );
        continue;
      }
      counts.other += 1;
    }
  }
  return { problems, counts };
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

/**
 * A11: a file that runs from a timer or an interval must say how its work is scoped.
 *
 * Every hole found in this campaign had the same shape: work that ran with no request
 * behind it, through a client that does not refuse an unscoped query. The scoped client
 * throws when no tenant is bound, so a scoped worker fails loudly; the plain client
 * returns rows, so an unscoped worker looks healthy and reads the whole estate. Six
 * background paths were fixed by hand; this is the tripwire that says a seventh
 * appeared.
 *
 * It asks about declaration rather than data flow: does the file that arms the timer
 * also name the mechanism it scopes its work with (runInTenantScope or activeTenants),
 * or is it in the register with a reason? A static check cannot prove a query is scoped
 * - A9 and A10 read statements, not intent - but it can refuse to let a new timed file
 * say nothing at all.
 *
 * The register may only shrink. An entry that no longer names a timed file is a stale
 * reason, and stale reasons are how a register stops meaning anything.
 */
const TIMER_REGISTER = 'scripts/tenant-binding-timer-plain-client.json';

function a11TimerFiles(services, outOfPath) {
  const path = join(ROOT, TIMER_REGISTER);
  let entries = [];
  if (existsSync(path)) {
    try {
      entries = JSON.parse(readFileSync(path, 'utf8')).entries ?? [];
    } catch (err) {
      console.error(`Fail: ${TIMER_REGISTER} is not valid JSON: ${err.message}`);
      process.exit(1);
    }
  }
  const listed = new Map(entries.map((entry) => [entry.file, entry.why]));
  const problems = [];
  const found = [];

  for (const service of services) {
    if (outOfPath.has(service)) continue;
    if (!existsSync(join(ROOT, 'services', service, 'prisma', 'schema.prisma'))) continue;
    for (const file of sourceFiles(service)) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(file, 'utf8');
      if (!/\bsetInterval\s*\(/.test(source)) continue;
      const relativePath = relative(ROOT, file);
      found.push(relativePath);
      if (/\brunInTenantScope\s*\(|\bactiveTenants\s*\(/.test(source)) continue;
      if (listed.has(relativePath)) continue;
      problems.push(
        `${service}: A11 runs from a timer without naming how its work is scoped (no runInTenantScope, no activeTenants) and is not in ${TIMER_REGISTER} (${relativePath})`
      );
    }
  }

  for (const [file, why] of listed) {
    if (!found.includes(file)) {
      problems.push(`A11 register names ${file}, which no longer arms a timer; remove the entry rather than leaving a reason nobody can check (${why})`);
    }
  }

  if (process.env.A11_DEBUG) {
    for (const file of found.slice().sort()) {
      const label = listed.has(file)
        ? ' [registered]'
        : /\brunInTenantScope\s*\(|\bactiveTenants\s*\(/.test(readFileSync(join(ROOT, file), 'utf8'))
          ? ' [declares its scope]'
          : ' [NEEDS AN ENTRY]';
      console.log(`  timer: ${file}${label}`);
    }
  }
  return { problems, found, registered: listed.size };
}

// A7 is fleet-wide and independent of the allowlist: a cross-tenant client
// constructed anywhere but a declared site is an escape that no allowlist entry
// describes, so it is checked for every service, converted or not.
for (const result of results) {
  for (const file of a7ConstructionSites(sourceFiles(result.service))) {
    problems.push(`${result.service}: A7 constructs a cross-tenant client outside the declared construction sites (${file})`);
  }
}

// A9 is fleet-wide for the same reason: the statement, not the service's class,
// is what decides whether a many-write can reach another tenant's rows.
const manyWrites = a9ManyWrites(services, allowlist, outOfPath);
problems.push(...manyWrites.problems);

// A10 is the same shape as A9: the statement, not the service's class, decides.
const arrayTransactions = a10ArrayTransactions(services, allowlist, outOfPath);
problems.push(...arrayTransactions.problems);

// A11 is about where the work runs, not what the statement looks like: a timer fires
// with no request behind it, so nothing above it has bound a tenant.
const timerFiles = a11TimerFiles(services, outOfPath);
problems.push(...timerFiles.problems);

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
console.log(
  `  array-form $transaction: ${arrayTransactions.counts.measured} measured, ${arrayTransactions.counts.other} on a client that is not scoped, ` +
    `${arrayTransactions.counts.scoped} on the scoped client, ${arrayTransactions.counts.unresolved} unresolved`
);
console.log(
  `  timed workers: ${timerFiles.found.length} arm a timer, ${timerFiles.registered} registered, ${timerFiles.found.length - timerFiles.registered} name their scope in the file\n` +
  `  many-writes: ${manyWrites.counts.measured} measured, ${manyWrites.counts.scoped} through the scoped client, ` +
    `${manyWrites.counts.predicated} name the tenant, ${manyWrites.counts.registered} registered, ` +
    `${manyWrites.counts.failed} failing` +
    `${manyWrites.counts.unmeasured > 0 ? `, ${manyWrites.counts.unmeasured} in allowlisted services not measured yet` : ''}`
);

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
