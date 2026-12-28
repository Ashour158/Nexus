"""Optional 500-session residency test, on the disposable combined clone only.

487 fresh CRM users exercise password verification and session persistence at the
auth module boundary. The ordinary probe logs in 10 CRM and 3 Desk users via
HTTP. All 500 then exercise the deployed HTTP services before, during and after
the private broker outage. Keep bounded concurrency on a shared host. This is
neither a 500-request burst nor production-sized throughput certification.
"""

from pathlib import Path
import json
import subprocess as sp


def sessions(pg, auth, ops):
    """Never seed the source or emit tokens into logs or command arguments."""
    mode = "{{.HostConfig.NetworkMode}}"
    ops.require(
        ops.run("docker", "inspect", pg, "--format", mode) == "none",
        "expected offline clone",
    )
    ops.require(
        ops.run("docker", "inspect", auth, "--format", mode) == "container:" + pg,
        "auth is not on the restored database namespace",
    )
    ops.capacity()
    ops.sql(
        pg,
        "auth_service",
        """
        BEGIN;
        INSERT INTO "User" (id,"tenantId",email,"emailVerified","keycloakId","passwordHash","firstName","lastName","updatedAt")
        SELECT 'cqa33'||lpad(i::text,20,'0'),'crm26','qa33-'||i||'@example.test',true,
               'qa33-'||i,"passwordHash",'Resident','QA',now()
        FROM "User" CROSS JOIN generate_series(1,487) AS i
        WHERE "tenantId"='crm26' AND email='sales_rep@example.test';
        INSERT INTO "UserRole" (id,"userId","roleId")
        SELECT 'resident-'||i||'-'||r.id,'cqa33'||lpad(i::text,20,'0'),r."roleId"
        FROM "UserRole" r JOIN "User" u ON r."userId"=u.id CROSS JOIN generate_series(1,487) AS i
        WHERE u."tenantId"='crm26' AND u.email='sales_rep@example.test';
        COMMIT;
    """,
    )
    ops.sql(
        pg,
        "crm_service",
        """
        INSERT INTO "Account" (id,"tenantId","ownerId",name,"updatedAt")
        SELECT 'cac33'||lpad(i::text,20,'0'),'crm26','cqa33'||lpad(i::text,20,'0'),
               'Session probe '||i,now() FROM generate_series(1,487) AS i;
    """,
    )
    result = sp.run(
        ["docker", "exec", "-i", auth, "node", "--input-type=module", "-e", FIXTURE],
        input=Path("keys/test-password").read_bytes(),
        capture_output=True,
        timeout=360,
    )
    ops.require(result.returncode == 0, "synthetic session setup failed")
    data = json.loads(result.stdout.splitlines()[-1])
    ops.require(len(data) == len(set(data)) == 487, "duplicate session")
    check(pg, ops)
    return data


def check(pg, ops):
    count = ops.sql(
        pg,
        "auth_service",
        """
        SELECT count(DISTINCT s."userId") FROM "Session" s
        JOIN "User" u ON u.id=s."userId"
        WHERE u."tenantId"='crm26' AND u.id LIKE 'cqa33%' AND s."expiresAt" > now();
    """,
    )
    ops.require(count == "487", "synthetic sessions missing or expired")
    print("PASS 487 distinct persistent fixture sessions", flush=True)


FIXTURE = r"""
import assert from 'node:assert/strict';
import {createAuthPrisma,createAuthPrismaRaw} from './dist/prisma.js';
import {createTenantScopedClient} from '@nexus/service-utils';
import {registerRawLookupClient} from './dist/lib/raw-lookup-client.js';
import {loginWithPassword,useRawPrismaForAuthLookups} from './dist/services/session-auth.js';
import {JwksKeyStore} from './dist/lib/jwt.js';
import {getAllPublicKeys,getSigningPrivateKey,getCurrentPublicKey} from './dist/jwt-keys.js';
const url = new URL(process.env.AUTH_DATABASE_URL);
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.pathname,'/auth_service');
assert.equal(process.env.REDIS_URL,'redis://127.0.0.1:6379');
assert.equal(process.env.NODE_ENV,'development');
const raw=createAuthPrismaRaw(), db=createTenantScopedClient(createAuthPrisma());
registerRawLookupClient(raw);
useRawPrismaForAuthLookups(raw);
const keys=new JwksKeyStore({rotationDays:90});
const pub=await getCurrentPublicKey();
const kid=Object.entries(await getAllPublicKeys()).find(([,v])=>v===pub)?.[0];
assert(kid);
await keys.importKeyPair(kid,await getSigningPrivateKey(),pub);
const password=(await new Response(process.stdin).text()).trim();
const sessions=[];
for(let i=1;i<=487;i++){
  const login=await loginWithPassword(keys,db,{requestContext:{set(){}}},
    'qa33-'+i+'@example.test',password,{userAgent:'isolated-resident-qa'},'crm26');
  assert.equal(login.mfaRequired,false);
  const claims=JSON.parse(Buffer.from(login.accessToken.split('.')[1],'base64url'));
  assert.equal(claims.tenantId,'crm26');
  assert.equal(claims.sub,'cqa33'+String(i).padStart(20,'0'));
  sessions.push(login.accessToken);
}
process.stdout.write(JSON.stringify(sessions)+'\n',()=>process.exit(0));
"""
