"""Exercise revocation against a scratch copy and the live private Desk peer.

From the dedicated acceptance directory only. Requires the deployment's run26
login helper. Never change the active grants or the running service environment.
"""

import json
import os
from pathlib import Path
import subprocess
import uuid

if os.getenv("NEXUS_ACCEPTANCE") != "pilot26" or Path.cwd() != Path(
    "/srv/nexus-accept-450-9"
):
    raise SystemExit("Dedicated pilot26 deployment required")

from run26 import login  # noqa: E402

clone = "cycle27_" + uuid.uuid4().hex[:12]
pg = ["docker", "compose", "exec", "-T", "pg"]
program = r"""
import assert from 'node:assert/strict';
const { db, token } = JSON.parse(await new Response(process.stdin).text());
assert.match(db, /^cycle27_[0-9a-f]{12}$/);
for (const key of ['CRM_DATABASE_URL','DATABASE_URL']) {
  const u = new URL(process.env[key]);
  assert.equal(u.pathname, '/crm_service');
  u.pathname = '/' + db;
  process.env[key] = u.toString();
}
process.env.CRM_HTTP_ONLY = 'true';
const raw = process.env.NEXUS_DESK_BRIDGE;
const [pair] = JSON.parse(raw);
assert.equal(pair.pairId, 'pilot26');
const {buildServer} = await import('./dist/server.js');
const {app,prismaHealth} = await buildServer();
const base = '/api/v1/accounts/acme26/desk';
const read = async (path, code, payload) => {
  const resp = await app.inject({url:base+path, method:payload ? 'POST':'GET',
    headers:{authorization:'Bearer '+token}, ...(payload && {payload})});
  assert.equal(resp.statusCode,code,path+' returned '+resp.statusCode);
  return resp.json().data;
};
const sel = '?contactId=salma26', other = '?contactId=rana26';
const thread = '/conversation'+sel+'&caseId=cmy7dngnu00f9xbll7g9c4jcr';
const file = '/attachment'+sel+'&caseId=cmy7dngnu00f9xbll7g9c4jcr&messageId=cmy7e38fu001bxjvevdlm0m4v&attachmentId=cmy7e38gh001dxjveye56nvv8';
let passed = false;
try {
  const [{database}] = await prismaHealth.$queryRawUnsafe('SELECT current_database() AS database');
  assert.equal(database, db);
  delete process.env.NEXUS_DESK_BRIDGE;
  assert.equal((await read('',200)).connected,false);
  process.env.NEXUS_DESK_BRIDGE = raw;
  assert.equal((await read(other,200)).total,0);
  assert.ok((await read(sel,200)).total > 0);
  assert.ok((await read(thread,200)).messages.length > 0);
  assert.ok((await read(file,200)).contentBase64);
  const change = async (accountId, active) => {
    const n = await prismaHealth.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL app.current_tenant_id = 'crm26'");
      return tx.contact.updateMany({where:{tenantId:'crm26',id:'salma26'},data:{accountId,isActive:active}});
    });
    assert.equal(n.count,1);
  };
  for(const [accountId,active] of [['acme26',false],['cacmepilot260000000000001',true]]) {
    await change(accountId,active);
    await read(sel,403); await read(thread,403); await read(file,403);
    assert.equal((await read(other,200)).total,0);
    await change('acme26',true);
    await read(thread,200);
  }
  console.log('CHECK active, removed, moved and returned identity');
  const link = pair.links.find(l=>l.accountId==='acme26');
  link.requesters.push({...link.requesters[0]});
  process.env.NEXUS_DESK_BRIDGE=JSON.stringify([pair]);
  await read(sel,403);
  link.requesters.pop();
  process.env.NEXUS_DESK_BRIDGE=raw;
  await read('/disconnect',200,{confirmAccountId:'acme26'});
  await read(sel,403); await read(thread,403); await read(file,403);
  await read('/referrals'+sel,403);
  console.log('CHECK disconnect denied summary, message, file and referral');
  pair.epoch++;
  pair.deskTenantId='unconfirmed27';
  process.env.NEXUS_DESK_BRIDGE=JSON.stringify([pair]);
  await read(sel,403);
  process.env.NEXUS_DESK_BRIDGE=raw;
  await read(sel,403);
  console.log('CHECK refused unpaired tenant and replay of revoked epoch');
  passed = true;
} finally {
  await app.close(); await prismaHealth.$disconnect();
}
if (passed) process.exit(0);
"""
subprocess.run(pg + ["createdb", "-U", "postgres", clone], check=True)
try:
    dump = subprocess.check_output(
        pg + ["pg_dump", "-U", "postgres", "-Fc", "crm_service"]
    )
    subprocess.run(
        pg + ["pg_restore", "-U", "postgres", "--exit-on-error", "-d", clone],
        input=dump,
        check=True,
    )
    result = subprocess.run(
        [
            "docker",
            "compose",
            "exec",
            "-T",
            "crm-service",
            "node",
            "--input-type=module",
            "-e",
            program,
        ],
        input=json.dumps(dict(db=clone, token=login("SUPER_ADMIN"))),
        capture_output=True,
        text=True,
        timeout=90,
    )
    print(*(s for s in result.stdout.splitlines() if s.startswith("CHECK ")), sep="\n")
    if result.returncode:
        print(result.stderr[-700:])
        raise SystemExit(1)
finally:
    if clone.startswith("cycle27_") and len(clone) == 20:
        subprocess.run(pg + ["dropdb", "-U", "postgres", "--force", clone], check=True)
