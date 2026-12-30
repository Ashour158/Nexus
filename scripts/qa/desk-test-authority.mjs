// Test fixture only. Never publish generated credentials or the test authority.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { approve, reserve, authorize } from './desk-approve.mjs';
import { prepare } from './desk-pair.mjs';

assert.equal(process.env.NEXUS_PAIR_FIXTURE, 'network-disabled');
const { source, accountId, buyers } = JSON.parse(await new Response(process.stdin).text());
assert.equal(source.deskTenantId, 'desk26');
assert.equal(source.epoch, 1);
const crmKey = generateKeyPairSync('ed25519');
const root = mkdtempSync('/tmp/authority-');
mkdirSync(root + '/epochs');
const bundles = buyers.map(({ tenantId, requesterId, requesterEmail }, index) => {
  const pairId = index ? 'queue31' : source.pairId;
  const actors = ['crm-SUPER_ADMIN', index ? 'queue-owner' : 'qa-SUPER_ADMIN'];
  const person = { contactId: source.contactId, requesterId, requesterEmail, confirmed: true };
  const proposal = {
    pairId,
    epoch: 1,
    crmTenantId: 'crm26',
    deskTenantId: tenantId,
    crmOrigin: 'https://127.0.0.1:3980',
    deskOrigin: 'https://127.0.0.1:' + (3981 + index),
    crmApproval: 'sales31',
    deskApproval: 'support31',
    crmEntitled: true,
    deskEntitled: true,
    crmTerms: 'test1',
    deskTerms: 'test2',
    expiresAt: new Date(Date.now() + 600000).toISOString(),
    links: [
      {
        accountId,
        confirmed: true,
        requesters: [person],
        crmActors: [actors[0]],
        deskActors: [actors[1]],
        scopes: ['summary', 'account', 'referral', 'referrals', 'service-case'],
      },
    ],
  };
  const keys = [crmKey, generateKeyPairSync('ed25519')];
  const sides = ['crm', 'desk'];
  const roster = {
    routes: [
      {
        pairId,
        epoch: 1,
        enabled: true,
        crmTenantId: 'crm26',
        deskTenantId: tenantId,
        identities: [
          {
            accountId,
            contactId: source.contactId,
            requesterId,
            requesterEmail,
            reviewRef: 'pilot31',
            active: true,
            sharedMailbox: false,
          },
        ],
      },
    ],
    tenants: sides.map((side, i) => ({
      side,
      tenantId: proposal[side + 'TenantId'],
      terms: proposal[side + 'Terms'],
      origin: proposal[side + 'Origin'],
      entitled: true,
      validUntil: proposal.expiresAt,
      seats: 1,
      activeActors: [actors[i]],
      admins: [
        {
          actorId: actors[i],
          principalId: actors[i],
          active: true,
          role: 'SUPER_ADMIN',
          publicKey: keys[i].publicKey.export({ type: 'spki', format: 'pem' }),
        },
      ],
    })),
  };
  const approvals = sides.map((side, i) => approve(proposal, side, actors[i], keys[i].privateKey));
  assert.throws(() => authorize([proposal], approvals.slice(0, 1), roster));
  for (const policy of roster.tenants) {
    policy.entitled = false;
    assert.throws(() => authorize([proposal], approvals, roster));
    policy.entitled = true;
  }
  writeFileSync(root + '/roster.json', JSON.stringify(roster));
  const [receipt] = reserve(root, [proposal], approvals);
  assert.throws(() => reserve(root, [proposal], approvals));
  const { crm, desk } = prepare([proposal]);
  for (const grant of [...crm, ...desk]) grant.rosterDigest = receipt.rosterDigest;
  return { crm, desk, roster };
});
process.stdout.write(JSON.stringify(bundles));
