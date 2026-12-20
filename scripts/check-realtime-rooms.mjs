#!/usr/bin/env node
/**
 * Realtime room gate: every room a socket can join, and every room an event is emitted
 * to, must be derived from the server's own view of the tenant.
 *
 * Why this exists: contact:subscribe and account:subscribe used to join a global room
 * named from a client-supplied id, and the consumers emitted to that same global room,
 * so a socket authenticated for one tenant received another tenant's record events.
 * Scoping the room fixed the two handlers that existed; this check is what keeps the
 * next handler, and the next consumer, honest.
 *
 * What it proves: the shape of every join and emit site in services/realtime-service.
 * What it does not prove: that the authorization behind a room is correct. A room can be
 * correctly tenant-scoped and still be one the user has no permission to read, which is
 * why deal:subscribe keeps authorizeDealRoom.
 *
 * Rules, both binary:
 *   join  socket.join(<helper>(tenant, ...))  - <helper> must come from socket/rooms.ts,
 *         and for a record room (contact/account/deal) its first argument must be the
 *         socket's verified tenant: `(socket as AuthedSocket).data.user.tenantId`, or a
 *         local `const tenantId = ...` assigned from exactly that expression.
 *   emit  io.to(<helper>(tenant, ...))        - for a record room the first argument must
 *         be `envelope.tenantId`, the event's own tenant, never a payload field.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join as joinPath, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const serviceDir = joinPath(root, 'services/realtime-service/src');
const RECORD_HELPERS = new Set(['contactRoom', 'accountRoom', 'dealRoom']);
const ALL_HELPERS = new Set(['contactRoom', 'accountRoom', 'dealRoom', 'userRoom', 'tenantRoom', 'moduleRoom', 'moduleRecordRoom']);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const p = joinPath(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      out.push(...walk(p));
    } else if (p.endsWith('.ts')) {
      out.push(p);
    }
  }
  return out;
}

const VERIFIED_TENANT = /\(\s*socket\s+as\s+AuthedSocket\s*\)\s*\.\s*data\s*\.\s*user\s*\.\s*tenantId/;
const failures = [];
let joinSites = 0;
let emitSites = 0;

for (const file of walk(serviceDir)) {
  if (file.endsWith('socket/rooms.ts')) continue;
  const src = readFileSync(file, 'utf8');
  const lines = src.split('\n');
  const rel = relative(root, file);

  // A local tenant variable is trusted only when it is assigned from the verified socket.
  const verifiedLocals = new Set();
  for (const m of src.matchAll(/const\s+(\w+)\s*=\s*([^;\n]*)/g)) {
    if (VERIFIED_TENANT.test(m[2])) verifiedLocals.add(m[1]);
  }
  const isVerifiedTenantExpr = (expr) => {
    const t = expr.trim();
    if (VERIFIED_TENANT.test(t)) return true;
    return /^[A-Za-z_$][\w$]*$/.test(t) && verifiedLocals.has(t);
  };

  lines.forEach((line, i) => {
    if (line.trim().startsWith('*') || line.trim().startsWith('//')) return;
    const at = `${rel}:${i + 1}`;

    const join = line.match(/socket\.join\(\s*([A-Za-z_$][\w$]*)\(\s*([^,)]*)/);
    if (join) {
      joinSites += 1;
      const [, helper, firstArg] = join;
      if (!ALL_HELPERS.has(helper)) {
        failures.push(`${at}: join room comes from ${helper}(), which is not a room helper in socket/rooms.ts`);
      } else if (RECORD_HELPERS.has(helper) && !isVerifiedTenantExpr(firstArg)) {
        failures.push(`${at}: ${helper}() first argument is '${firstArg.trim()}', which is not the socket's verified tenant`);
      }
    }

    const emit = line.match(/io\.to\(\s*([A-Za-z_$][\w$]*)\(\s*([^,)]*)/);
    if (emit) {
      emitSites += 1;
      const [, helper, firstArg] = emit;
      if (!ALL_HELPERS.has(helper)) {
        failures.push(`${at}: emit room comes from ${helper}(), which is not a room helper in socket/rooms.ts`);
      } else if (RECORD_HELPERS.has(helper) && firstArg.trim() !== 'envelope.tenantId') {
        failures.push(`${at}: ${helper}() first argument is '${firstArg.trim()}', which is not envelope.tenantId`);
      }
    }
  });
}

if (joinSites === 0) {
  failures.push('no socket.join sites found: the walk is looking in the wrong place, refusing to report success for nothing');
}

if (failures.length > 0) {
  console.error('Realtime room gate: FAILED');
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`Realtime room gate: OK - ${joinSites} join site(s) and ${emitSites} emit site(s) all derive their room from the server-verified tenant`);
