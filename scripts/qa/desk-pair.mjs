// Offline pairing. Input is a private operator inventory. Never emit a secret to the console.
import { reserve } from './desk-approve.mjs';
import { randomBytes } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function requireValid(condition) {
  if (!condition) throw new Error('Invalid connection inventory');
}
const identifier = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function origin(value) {
  const u = new URL(value);
  requireValid(u.protocol === 'https:' && u.origin === value);
  return value;
}
function actors(values) {
  requireValid(Array.isArray(values) && values.every(identifier) && new Set(values).size === values.length);
  return values;
}
export function prepare(inventory, now = Date.now()) {
  requireValid(Array.isArray(inventory) && inventory.length > 0);
  const seen = new Set(),
    crm = [],
    desk = [],
    finance = [],
    assets = [];
  function unique(...key) {
    const k = JSON.stringify(key);
    requireValid(!seen.has(k));
    seen.add(k);
  }
  for (const entry of inventory) {
    const { pairId, crmTenantId, deskTenantId, epoch, expiresAt, links, crmApproval, deskApproval } = entry;
    requireValid([pairId, crmTenantId, deskTenantId, crmApproval, deskApproval].every(identifier));
    requireValid(crmApproval !== deskApproval && entry.crmEntitled === true && entry.deskEntitled === true);
    requireValid(Number.isSafeInteger(epoch) && epoch >= 1 && epoch <= 2147483647);
    requireValid(
      Date.parse(expiresAt) > now &&
        Date.parse(expiresAt) <= now + 30 * 86400000 &&
        new Date(expiresAt).toISOString() === expiresAt,
    );
    requireValid(Array.isArray(links) && links.length > 0);
    unique('pair', pairId);
    const common = {
      pairId,
      crmTenantId,
      deskTenantId,
      epoch,
      expiresAt,
      secret: randomBytes(32).toString('hex'),
    };
    const crmLinks = [],
      deskLinks = [],
      unitLinks = [];
    for (const link of links) {
      const { confirmed, accountId, requesterId, requesterEmail, scopes, crmActors, deskActors } = link;
      requireValid(confirmed === true && identifier(accountId));
      // A top-level contactId would be silently discarded by the single-requester grant.
      requireValid(link.contactId === undefined);
      const multi = link.requesters !== undefined;
      if (multi)
        requireValid(
          Array.isArray(link.requesters) &&
            link.requesters.length >= 1 &&
            link.requesters.length <= 100 &&
            requesterId === undefined &&
            requesterEmail === undefined,
        );
      unique('account', crmTenantId, accountId);
      const identities = (multi ? link.requesters : [link]).map((person) => {
        const { requesterId, requesterEmail, contactId } = person;
        requireValid(person.confirmed === true && identifier(requesterId));
        if (multi) {
          requireValid(identifier(contactId));
          unique('contact', crmTenantId, contactId);
        }
        requireValid(typeof requesterEmail === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requesterEmail));
        unique('requester', deskTenantId, requesterId);
        unique('email', deskTenantId, requesterEmail.toLowerCase());
        return { confirmed: true, contactId, requesterId, requesterEmail };
      });
      requireValid(
        actors(scopes).length &&
          scopes.every((x) =>
            [
              'account',
              'service-case',
              'summary',
              'create',
              'referral',
              'conversation',
              'attachment',
              'reply',
              'referrals',
              'units',
            ].includes(x),
          ),
      );
      requireValid(
        !(scopes.includes('create') || scopes.includes('service-case')) || scopes.includes('summary'),
      );
      requireValid(
        !scopes.includes('referral') || (scopes.includes('account') && scopes.includes('summary')),
      );
      requireValid(actors(crmActors).length || !scopes.includes('summary'));
      requireValid(actors(deskActors).length || !scopes.includes('account'));
      requireValid(!scopes.includes('conversation') || scopes.includes('summary'));
      requireValid(
        !['attachment', 'reply'].some((s) => scopes.includes(s)) || scopes.includes('conversation'),
      );
      requireValid(!scopes.includes('referrals') || scopes.includes('referral'));
      if (scopes.includes('units')) {
        requireValid(identifier(link.customerId) && crmActors.length);
        unique('customer', deskTenantId, link.customerId);
        unitLinks.push({ confirmed, accountId, customerId: link.customerId, crmActors, scopes: ['units'] });
      }
      if (scopes.length === 1 && scopes[0] === 'units') continue;
      const shared = {
        confirmed,
        accountId,
        scopes: scopes.filter((s) => s !== 'units'),
        crmActors,
        deskActors,
      };
      crmLinks.push(
        multi
          ? { ...shared, requesters: identities.map(({ contactId }) => ({ contactId, confirmed: true })) }
          : shared,
      );
      deskLinks.push(
        multi ? { ...shared, requesters: identities } : { ...shared, requesterId, requesterEmail },
      );
    }
    if (unitLinks.length) {
      const assetGrant = { ...common, secret: randomBytes(32).toString('hex') };
      assets.push({ ...assetGrant, links: unitLinks });
      finance.push({
        ...assetGrant,
        deskOrigin: origin(entry.assetOrigin),
        links: unitLinks.map(({ confirmed, accountId, crmActors, scopes }) => ({
          confirmed,
          accountId,
          crmActors,
          scopes,
        })),
      });
    }
    if (!crmLinks.length) continue;
    crm.push({ ...common, deskOrigin: origin(entry.deskOrigin), links: crmLinks });
    desk.push({ ...common, crmOrigin: origin(entry.crmOrigin), links: deskLinks });
  }
  return { crm, desk, finance, assets };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const inventory = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    const grants = prepare(inventory);
    const dir = process.argv[3];
    if (dir) {
      const root = process.env.NEXUS_DESK_AUTHORITY_ROOT;
      requireValid(root && process.argv.length === 4 + 2 * inventory.length);
      const approvals = process.argv.slice(4).map((file) => JSON.parse(readFileSync(file, 'utf8')));
      mkdirSync(dir, { mode: 0o700 });
      const audit = reserve(root, inventory, approvals);
      for (const [key, value] of Object.entries(grants)) {
        for (const grant of value) {
          grant.rosterDigest = audit.find((a) => a.pairId === grant.pairId).rosterDigest;
        }
        writeFileSync(join(dir, key + '.json'), JSON.stringify(value), { mode: 0o600, flag: 'wx' });
      }
      // Operators must publish only complete bundles.
      writeFileSync(join(dir, 'issued.json'), JSON.stringify(audit), { mode: 0o600, flag: 'wx' });
    }
    console.log(
      JSON.stringify({
        pairs: grants.crm.length,
        links: grants.crm.reduce((n, p) => n + p.links.length, 0),
        written: !!dir,
      }),
    );
  } catch {
    console.error(
      'Pairing refused. Check the authority roster, approvals, seats, expiry, epoch history and fresh destination.',
    );
    process.exitCode = 1;
  }
}
