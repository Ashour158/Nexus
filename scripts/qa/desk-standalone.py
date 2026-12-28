"""Native CRM pilot. First run node scripts/qa/desk-legacy-hooks.mjs in the checkout.
Place the generated hooks and desk-operations.py beside this script in the pilot app directory.
NEXUS_ACCEPTANCE=pilot26 python3 app/desk-standalone.py

Restored data never leaves a network-disabled namespace. All passwords and keys
except the test user passwords are fresh. Never interrupt a source container.
Uses the normal login budget. This is not a 500-session capacity certification.
"""

import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess as sp
import time

spec = importlib.util.spec_from_file_location(
    "ops", Path(__file__).with_name("desk-operations.py")
)
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)
run, sql, require = ops.run, ops.sql, ops.require


def exercise():
    ops.capacity()
    source = ops.service("pg")
    targets = []
    key = secrets.token_hex(32)
    started = time.monotonic()
    try:
        pg = ops.spawn(
            "pg",
            ["--tmpfs", "/var/lib/postgresql/data:rw,size=500m"],
            {"POSTGRES_PASSWORD": secrets.token_hex(32)},
            ["postgres"],
        )
        targets.append(pg)
        ops.wait_ready(
            pg,
            "sh",
            "-ec",
            'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres',
        )
        require(
            run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}")
            == "none",
            "network",
        )
        sql(
            pg,
            "postgres",
            f"CREATE ROLE app_user LOGIN PASSWORD '{key}'; CREATE ROLE nexus_app; "
            "GRANT nexus_app TO app_user; CREATE ROLE ticket_outbox_relay; CREATE ROLE pilot26_relay;",
        )
        for db, tables in [
            ("auth_service", ['"User"', '"UserRole"', '"Tenant"']),
            ("crm_service", ops.TABLES["crm_service"] + ['"Lead"']),
            ("finance_service", ops.TABLES["finance_service"]),
            ("ticket_service", ops.TABLES["ticket_service"]),
        ]:
            original = ops.fingerprint(source, db, tables)
            archive = sp.check_output(
                ["docker", "exec", source, "pg_dump", "-U", "postgres", "-Fc", db],
                timeout=45,
            )
            run("docker", "exec", pg, "createdb", "-U", "postgres", db)
            run(
                "docker",
                "exec",
                "-i",
                pg,
                "pg_restore",
                "--exit-on-error",
                "-U",
                "postgres",
                "-d",
                db,
                data=archive,
            )
            require(original == ops.fingerprint(pg, db, tables), "fingerprints changed")
            print("PASS restored", db, len(tables), flush=True)

        # The legacy fixture key is not a CUID. Keep role membership and all
        # grants unchanged. The admin API requires production-shaped keys.
        sql(
            pg,
            "auth_service",
            """UPDATE "Role" SET id='csalesrep0000000000000001' WHERE id='role-SALES_REP' AND "tenantId"='crm26'""",
        )

        def companion(name, args, env=None, options=()):
            ops.capacity()
            image = run(
                "docker", "inspect", ops.service(name), "--format", "{{.Image}}"
            )
            cmd = [
                "docker",
                "run",
                "--rm",
                "-d",
                "--network",
                "container:" + pg,
                "--cpus",
                "1",
                "--memory",
                "768m",
                "--memory-swap",
                "768m",
                "--label",
                "pilot=resume29",
                *options,
            ]
            env = env or {}
            for k in env:
                cmd.extend(["-e", k])
            ident = (
                sp.check_output(
                    [*cmd, image, *args], env={**os.environ, **env}, timeout=15
                )
                .decode()
                .strip()
            )
            targets.append(ident)
            print("isolated", name, ident[:12], flush=True)
            return ident

        companion(
            "redis",
            ["redis-server", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction"],
        )
        kafka = companion(
            "kafka",
            [
                "sh",
                "-ec",
                """
            cp /etc/kafka/kraft/server.properties /tmp/qa.properties
            kafka-storage format -t "$(kafka-storage random-uuid)" -c /tmp/qa.properties
            exec kafka-server-start /tmp/qa.properties
        """,
            ],
            {"KAFKA_HEAP_OPTS": "-Xms128m -Xmx192m"},
            ["--tmpfs", "/tmp:rw,size=200m,mode=1777"],
        )
        ready = ["bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9092"]
        ops.wait_ready(kafka, *ready)
        common = dict(
            HOST="127.0.0.1",
            NODE_ENV="development",
            REDIS_URL="redis://127.0.0.1:6379",
            KAFKA_BROKERS="127.0.0.1:9092",
            KAFKA_BROKER="127.0.0.1:9092",
            FINANCE_SERVICE_URL="http://127.0.0.1:3002",
            TICKET_SERVICE_URL="http://127.0.0.1:3029",
            NODE_OPTIONS="--max-old-space-size=320",
            NEXUS_TENANT_ENFORCEMENT="on",
            AUTH_JWKS_URL="http://127.0.0.1:3000/.well-known/jwks.json",
            AUTH_SERVICE_URL="http://127.0.0.1:3000",
            CRM_SERVICE_URL="http://127.0.0.1:3001",
            CORS_ORIGIN="http://127.0.0.1:3000",
            JWT_SECRET=secrets.token_hex(32),
            JWT_REFRESH_SECRET=secrets.token_hex(32),
            INTERNAL_SERVICE_TOKEN=secrets.token_hex(32),
            ENCRYPTION_MASTER_KEY=secrets.token_hex(32),
        )
        for name, port in [
            ("auth", 3000),
            ("crm", 3001),
            ("ticket", 3029),
            ("finance", 3002),
        ]:
            db = f"postgresql://app_user:{key}@127.0.0.1:5432/{name}_service"
            env = dict(common, PORT=str(port), DATABASE_URL=db)
            env[name.upper() + "_DATABASE_URL"] = db
            if name == "crm":
                env["CRM_HTTP_ONLY"] = "true"
            replica = companion(
                name + "-service",
                ["node", "dist/index.js"],
                env,
                [
                    "-v",
                    f"{Path.cwd()}/crm:/app:ro",
                    "-w",
                    f"/app/services/{name}-service",
                ],
            )
            ops.wait_ready(
                replica,
                "node",
                "-e",
                f"fetch('http://127.0.0.1:{port}/health').then(r=>process.exit(r.ok?0:1))",
            )
        print("HTTP ready seconds", round(time.monotonic() - started, 1), flush=True)
        ops.capacity()
        probe = PROBE.replace(
            "/*HOOKS*/", Path("app/desk-legacy-hooks.cjs").read_text()
        )
        old = {}
        for table, db in [("Invoice", "finance_service"), ("Ticket", "ticket_service")]:
            old[table] = sql(
                pg,
                db,
                f"""SELECT id FROM "{table}" WHERE "tenantId"='crm26' AND id LIKE 'c%'
                       ORDER BY "createdAt" LIMIT 1""",
            )
            require(old[table].isalnum() and len(old[table]) >= 20, "missing old case")
        probe = probe.replace("/*PREVIOUS*/", json.dumps(old))
        result = sp.run(
            [
                "docker",
                "exec",
                "-i",
                replica,
                "node",
                "--input-type=module",
                "-e",
                probe,
            ],
            text=True,
            input=Path("keys/test-password").read_text(),
            timeout=125,
            capture_output=True,
        )
        print(result.stdout, flush=True)
        if result.returncode:
            print(result.stderr[-1100:], flush=True)
            raise RuntimeError("check failed")
        print("Total seconds", round(time.monotonic() - started, 1))
    finally:
        for ident in reversed(targets):
            sp.run(["docker", "rm", "-fv", ident], timeout=15, stdout=sp.DEVNULL)


PROBE = r"""
import assert from 'node:assert/strict';
const password = (await new Response(process.stdin).text()).trim();
assert.ok(!Object.keys(process.env).find(key=>key.includes('DESK')));
const call=async(port,path,token,data,expected,method)=>{
  const res=await fetch('http://127.0.0.1:'+port+'/api/v1/'+path,{method:method||(data?'POST':'GET'),redirect:'error',
    signal:AbortSignal.timeout(18000),headers:{...(token?{authorization:'Bearer '+token}:{}),
      ...(data?{'content-type':'application/json'}:{})},body:data?JSON.stringify(data):undefined});
  const body=await res.json();
  if(!token&&res.ok) return body.data;
  console.log(port,path.split('/')[0],path.split('/').length>2?path.split('/').at(-1):'',res.status,body.error?.code||'');
  if(expected) assert.equal(res.status,expected);
  else if(!res.ok) throw Error(String(body.error?.message||'request failed').slice(0,120));
  return body.data;
};
const login=async(role)=>(await call(3000,'auth/login',null,{email:role+'@example.test',password,workspaceSlug:'crm26'})).accessToken;
const seller=await login('seller27'), finance=await login('finance'), support=await login('customer_success'), admin=await login('admin');
const client=(port,token)=>({get:path=>call(port,path.slice(1),token),patch:(path,body)=>call(port,path.slice(1),token,body,200,'PATCH'),post:(path,body)=>call(port,path.slice(1),token,body)});
const adapter=name=>name==='@tanstack/react-query'?{useQuery:x=>x,useMutation:x=>x,useQueryClient:()=>({})}:name==='@/lib/api-client'?{
 apiClients:{accounts:client(3001,seller),leads:client(3001,seller),tickets:client(3029,support),finance:client(3002,finance)}}:{};
/*HOOKS*/
const firstName='Solo',lastName='Pilot',email='solo'+Date.now()+'@example.test';
const ownerId=JSON.parse(Buffer.from(seller.split('.')[1],'base64url')).sub;
const lead=await leads.useCreateLead().mutationFn({firstName,lastName,email,ownerId,company:'Solo Journey'});
const detail=await leads.useLead(lead.id).queryFn();
assert.ok(detail.email===email && detail.ownerId===ownerId);
const options=await call(3001,'pipelines',seller);
const pipeline=options.find(p=>p.isActive&&p.stages?.some(s=>!s.isWon&&!s.isLost));
console.log('Active pipelines',options.length,'with usable stage',!!pipeline);
const deal=pipeline?{createDeal:true,pipelineId:pipeline.id,stageId:pipeline.stages.find(s=>!s.isWon&&!s.isLost).id,
 dealName:'Solo pilot',dealAmount:125,expectedCloseDate:new Date(Date.now()+14*86400000).toISOString()}:{createDeal:false};
await call(3001,'leads/'+lead.id+'/convert',seller,{accountName:'Solo Journey',...deal},422);
await leads.useUpdateLead().mutationFn({id:lead.id,data:{gdprConsent:true}});
const converted=await leads.useConvertLead().mutationFn({id:lead.id,accountName:'Solo Journey',...deal});
const {accountId,contactId,dealId}=converted;
assert.ok(accountId && contactId && converted.leadId===lead.id);
const account=await accounts.useAccount(accountId).queryFn();
assert.ok(account.id===accountId);
const person=await call(3001,'contacts/'+contactId,seller);
assert.ok(person.accountId===accountId);
if(deal.createDeal){
 const sale=await call(3001,'deals/'+dealId,seller);
 assert.ok(sale.accountId===accountId);
}
const denied=await call(3001,'accounts/'+accountId+'/desk',support,undefined,403);
const invoice=await invoices.useCreateInvoice().mutationFn({accountId,currency:'USD',
 dueDate:new Date(Date.now()+30*86400000).toISOString(),lineItems:[{quantity:1,description:'Solo',unitPrice:125}]});
const invoiceId=invoice.id;
const issue=await call(3002,'invoices/'+invoiceId+'/send',finance,{});
assert.ok(issue.status==='SENT');
const pay={id:invoiceId,data:{amount:125,currency:'USD',method:'BANK_TRANSFER',reference:'solo-'+invoiceId}};
const payment=await invoices.useRecordPayment().mutationFn(pay);
const repeat=await invoices.useRecordPayment().mutationFn(pay);
const paid=await invoices.useInvoice(invoiceId).queryFn();
const receipts=await invoices.useInvoicePayments(invoiceId).queryFn();
assert.ok(paid.status==='PAID' && receipts.length===1 && payment.id===repeat.id);
console.log('PASS USD 125 and one receipt on retry');
const fields={subject:'Solo pilot help',accountId,requesterContactId:contactId,requesterEmail:email};
await call(3029,'tickets',seller,fields,403);
await call(3029,'tickets',support,fields,422);
for (const [module,recordId] of [['account',accountId],['contact',contactId]]) {
  await call(3001,'sharing/manual',admin,{module,recordId,granteeType:'USER',granteeId:'crm-CUSTOMER_SUCCESS',accessLevel:'READ'});
}
const disconnected=await call(3001,'accounts/'+accountId+'/desk',support);
assert.ok(disconnected.connected===false);
const ticket=await tickets.useCreateTicket().mutationFn(fields);
const saved=await tickets.useTicket(ticket.id).queryFn();
assert.ok(saved.accountId===accountId && saved.requesterContactId===contactId && saved.id===ticket.id);
console.log('PASS disconnected native case and prior 8e520482 client hooks');
const prior=/*PREVIOUS*/;
const previousInvoice=await invoices.useInvoice(prior.Invoice).queryFn();
const previousTicket=await tickets.useTicket(prior.Ticket).queryFn();
assert.ok(previousInvoice.id===prior.Invoice && previousTicket.id===prior.Ticket);
console.log('PASS pre-existing invoice and ticket old links');
const officer=await login('super_admin');
const extension=await call(3000,'roles',officer,{name:'Native case intake',permissions:['tickets:create']},201);
const grant=async(ids)=>call(3000,'users/'+ownerId+'/roles',officer,{roleIds:['csalesrep0000000000000001',...ids]},200,'PATCH');
await grant([extension.id]);
const enabled=await login('seller27');
const intake=await call(3029,'tickets',enabled,{...fields,subject:'Seller follow up'},201);
assert.equal(intake.accountId,accountId);
const foreign='cacmepilot260000000000001';
assert.equal((await call(3001,'accounts/'+foreign,admin)).id,foreign);
assert.equal((await call(3001,'contacts/'+contactId,admin)).accountId,accountId);
await call(3029,'tickets',admin,{...fields,accountId:foreign},422);
await call(3029,'tickets/'+intake.id,admin,{accountId:foreign},422,'PATCH');
assert.equal((await tickets.useTicket(intake.id).queryFn()).accountId,accountId);
console.log('PASS visible but unrelated customer refused on create and partial edit');
await call(3029,'tickets/'+intake.id,enabled,undefined,403);
assert.equal((await tickets.useTicket(intake.id).queryFn()).requesterContactId,contactId);
await grant([]);
await call(3029,'tickets',await login('seller27'),fields,403);
console.log('PASS seller creation only via explicit grant then withdrawal');

"""
if __name__ == "__main__":
    require(
        os.getenv("NEXUS_ACCEPTANCE") == "pilot26"
        and Path.cwd() == Path("/srv/nexus-accept-450-9"),
        "wrong pilot",
    )
    os.umask(0o077)
    exercise()
