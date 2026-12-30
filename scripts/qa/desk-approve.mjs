// Each tenant administrator signs the reviewed proposal on their own machine.
// Issuance uses a separate operator-controlled public roster and durable epoch ledger.
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sides = ['crm', 'desk'];
const id = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function expect(ok) {
  if (!ok) throw new Error('Connection authorization refused');
}
function message(proposal, side, actorId, signedAt) {
  expect(sides.includes(side) && id(actorId) && id(proposal.pairId));
  return Buffer.from(JSON.stringify(['nexus-desk-pair-v1', side, actorId, signedAt, digest(proposal)]));
}
export function approve(proposal, side, actorId, privateKey, signedAt = Date.now()) {
  return {
    pairId: proposal.pairId, side, actorId, signedAt,
    signature: sign(null, message(proposal, side, actorId, signedAt), privateKey).toString('base64'),
  };
}
const only = (rows) => {
  expect(rows.length === 1);
  return rows[0];
};
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));

export function authorize(proposals, approvals, roster, now = Date.now()) {
  expect(Array.isArray(approvals) && approvals.length === 2 * proposals.length);
  const audit = [];
  for (const p of proposals) {
    const admins = new Set(), keys = new Set(), sidesAudit = [];
    expect(id(p.pairId) && Number.isSafeInteger(p.epoch) && p.epoch > 0);
    const route = only(roster.routes.filter((r) => r.pairId === p.pairId));
    expect(route.enabled === true && route.epoch === p.epoch);
    expect(p.epoch === 1 || (id(p.reconciliationRef) && p.reconciliationRef === route.reconciliationRef));
    // Never carry access across a transfer based on an email or account name.
    // Current active, non-shared identities must match the steward's exact reviewed tuple.
    for (const link of p.links) {
      for (const person of link.requesters ?? [link]) {
        const identity = only(route.identities.filter((row) => row.requesterId === person.requesterId));
        expect(identity.active === true && identity.sharedMailbox === false && id(identity.reviewRef));
        expect(identity.accountId === link.accountId && identity.contactId === person.contactId);
        expect(identity.requesterEmail === person.requesterEmail);
        if (link.scopes.includes('units')) expect(identity.customerId === link.customerId);
      }
    }
    for (const side of sides) {
      const tenantId = p[side + 'TenantId'];
      // Both counterparties must have the exact, active routing decision.
      expect(route[side + 'TenantId'] === tenantId);
      const policy = only(roster.tenants.filter((r) => r.side === side && r.tenantId === tenantId));
      expect(policy.origin === p[side + 'Origin'] && policy.entitled === true);
      expect(typeof p.expiresAt === 'string' && Date.parse(policy.validUntil) >= Date.parse(p.expiresAt));
      expect(id(policy.terms) && p[side + 'Terms'] === policy.terms);
      expect(Number.isSafeInteger(policy.seats) && policy.seats > 0);
      expect(Array.isArray(policy.activeActors) && policy.activeActors.every(id));
      const actors = new Set(policy.activeActors);
      expect(actors.size === policy.activeActors.length && actors.size <= policy.seats);
      for (const link of p.links) {
        expect(link[side + 'Actors'].every((actor) => actors.has(actor)));
        if (link.scopes.includes('units')) expect(route.assetOrigin === p.assetOrigin);
      }
      const a = only(approvals.filter((row) => row.side === side && row.pairId === p.pairId));
      expect(Number.isSafeInteger(a.signedAt) && now >= a.signedAt && now - a.signedAt <= 900000);
      const admin = only(policy.admins.filter((row) => row.actorId === a.actorId));
      expect(admin.active === true && admin.role === 'SUPER_ADMIN' && id(admin.principalId));
      expect(!admins.has(admin.principalId));
      admins.add(admin.principalId);
      expect(typeof admin.publicKey === 'string' && admin.publicKey.startsWith('-----BEGIN PUBLIC KEY-----'));
      const key = createPublicKey(admin.publicKey);
      expect(key.asymmetricKeyType === 'ed25519');
      const fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
      expect(!keys.has(fingerprint));
      keys.add(fingerprint);
      const signature = Buffer.from(a.signature, 'base64');
      expect(signature.length === 64 && signature.toString('base64') === a.signature);
      expect(verify(null, message(p, side, a.actorId, a.signedAt), key, signature));
      sidesAudit.push({ side, tenantId, actorId: a.actorId, fingerprint, signedAt: a.signedAt, terms: policy.terms });
    }
    const rosterDigest = digest([route, [p.crmTerms, p.crmOrigin], [p.deskTerms, p.deskOrigin]]);
    audit.push({ pairId: p.pairId, epoch: p.epoch, digest: digest(p), issuedAt: now,
      crmTenantId: p.crmTenantId, deskTenantId: p.deskTenantId, rosterDigest, approvals: sidesAudit });
  }
  return audit;
}

// A requester is the durable case owner. Account IDs are aliases scoped to an
// epoch, never lookup fallbacks. Retain retired identities as tombstones so a
// later rotation cannot bypass review by temporarily omitting the requester.
function recordAliases(entry, proposal, previous) {
  if (previous) {
    expect(previous.crmTenantId === entry.crmTenantId && previous.deskTenantId === entry.deskTenantId);
    expect(Array.isArray(previous.aliases));
  }
  const aliases = previous?.aliases ?? [];
  const moves = proposal.identityMoves ?? [];
  expect(Array.isArray(moves));
  const used = new Set();
  for (const link of proposal.links) {
    for (const person of link.requesters ?? [link]) {
      const { requesterId, contactId } = person;
      const emailDigest = digest(person.requesterEmail.toLowerCase());
      const prior = aliases.findLast((a) => a.requesterId === requesterId);
      // A retired contact or mailbox must never silently acquire another
      // requester's tickets, even when the old identity left the current roster.
      expect(!aliases.some((a) => a.requesterId !== requesterId &&
        (a.emailDigest === emailDigest || (contactId && a.contactId === contactId))));
      const target = { accountId: link.accountId, contactId: contactId ?? null };
      if (prior && (prior.accountId !== target.accountId || prior.contactId !== target.contactId ||
          prior.emailDigest !== emailDigest || prior.epoch !== entry.epoch - 1)) {
        const move = only(moves.filter((m) => m.requesterId === requesterId));
        expect(move.fromEpoch === prior.epoch && move.fromAccountId === prior.accountId &&
          move.fromContactId === prior.contactId && move.toAccountId === target.accountId &&
          move.toContactId === target.contactId && move.reviewRef === proposal.reconciliationRef);
        used.add(move);
      }
      aliases.push({ epoch: entry.epoch, requesterId, ...target, emailDigest });
    }
  }
  expect(used.size === moves.length);
  entry.aliases = aliases;
}

// The ledger directory is provisioned separately. Never create it from caller input.
// Reservations are exclusive. An interrupted issuance burns its epoch rather than permitting reuse.
export function reserve(root, proposals, approvals, now = Date.now()) {
  const audit = authorize(proposals, approvals, read(join(root, 'roster.json')), now);
  const records = audit.map((entry) => {
    const prefix = join(root, 'epochs', digest(entry.pairId) + '-');
    const proposal = proposals.find((p) => p.pairId === entry.pairId);
    let previous;
    if (entry.epoch > 1) {
      previous = read(prefix + (entry.epoch - 1) + '.json');
      expect(previous.pairId === entry.pairId && previous.epoch === entry.epoch - 1);
      expect(previous.digest === proposals.find((p) => p.pairId === entry.pairId).previousDigest);
      expect(/^[a-f0-9]{64}$/.test(previous.digest));
      if (previous.aliases === undefined) {
        // Upgrade an old receipt only from its exact, independently retained proposal.
        const prior = read(prefix + previous.epoch + '.proposal.json');
        expect(digest(prior) === previous.digest && prior.epoch === previous.epoch && prior.pairId === entry.pairId);
        previous.crmTenantId = prior.crmTenantId;
        previous.deskTenantId = prior.deskTenantId;
        recordAliases(previous, prior);
      }
    }
    recordAliases(entry, proposal, previous);
    return [prefix + entry.epoch + '.json', entry];
  });
  for (const [file, entry] of records) {
    writeFileSync(file, JSON.stringify(entry), { mode: 0o600, flag: 'wx', flush: true });
  }
  return audit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [inventory, pairId, side, actorId, keyFile, output] = process.argv.slice(2);
    const proposal = only(read(inventory).filter((v) => v.pairId === pairId));
    const approval = approve(proposal, side, actorId, readFileSync(keyFile));
    writeFileSync(output, JSON.stringify(approval), { mode: 0o600, flag: 'wx' });
    console.log('Approval written for independently reviewed proposal.');
  } catch {
    console.error('Could not sign the selected proposal. Check the inputs and fresh destination.');
    process.exitCode = 1;
  }
}
