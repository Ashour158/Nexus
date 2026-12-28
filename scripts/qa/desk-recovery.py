"""Isolated sign-in and write recovery. Invoke alongside desk-operations.py.
NEXUS_ACCEPTANCE=pilot26 python3 app/desk-recovery.py
NEXUS_ACCEPTANCE=pilot26 python3 app/desk-recovery.py --combined
NEXUS_ACCEPTANCE=pilot26 python3 app/desk-recovery.py --combined --replay

With --combined --replay --correct, also mount the matching Desk scripts and
SLA, Billing and shared builds. An ephemeral tenant-bound operator key signs a
correction for a second ticket. No secret is persisted or sent outside the clone.

The optional --resident flag adds 487 ephemeral fixture sessions through
the password service and verifies account ownership with bounded parallelism.
It is a session-residency drill, not proof of peak enterprise throughput.

The optional --replay drill requires the early-clock and usage-receipt migrations
and matching SLA and Billing consumers. See Desk services/sla-engine/RECOVERY.md.
It samples 13 batches per phase and kills only the clone SLA worker after a committed reply.
The combined option additionally restores seven Desk databases and starts a fresh
broker with the Desk topic registry. Three staff and ten CRM users perform four
batches of concurrent reads during each phase. A Desk ticket must survive a broker
kill and reach exactly one live SLA upon recovery. Only the clone sees these writes.

Restored data never leaves a network-disabled namespace. All passwords and keys
except the test user passwords are fresh. Never interrupt a source container.
Uses the normal login budget. This is not a 500-session capacity certification.
"""
import base64
import importlib.util
import json
import re
import sys
from urllib.parse import urlparse
import os
from pathlib import Path
import secrets
import subprocess as sp
import time

spec = importlib.util.spec_from_file_location("ops", Path(__file__).with_name("desk-operations.py"))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)
run, sql, require = ops.run, ops.sql, ops.require


def start_desk(pg, key, companion, verification=None):
    """Separate JWT trust and client mounts, shared offline network namespace."""
    sql(pg, "postgres", f"ALTER ROLE ticket_outbox_relay LOGIN PASSWORD '{key}';")
    pem = sp.check_output(["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"],
                          stderr=sp.DEVNULL)
    pub = sp.check_output(["openssl", "pkey", "-pubout"], input=pem)
    values = dict(
        JWT_PRIVATE_KEY=pem.decode().replace("\n", "\\n"), JWT_PUBLIC_KEY=pub.decode().replace("\n", "\\n"),
        HOST="127.0.0.1", NODE_OPTIONS="--max-old-space-size=320",
        REDIS_HOST="127.0.0.1", REDIS_URL="redis://127.0.0.1:6379",
        KAFKA_BROKERS="127.0.0.1:9092", KAFKA_BROKER="127.0.0.1:9092",
        AUTH_JWKS_URI="http://127.0.0.1:3301/.well-known/jwks.json",
        JWT_JWKS_URI="http://127.0.0.1:3301/.well-known/jwks.json",
        AUTH_SERVICE_URL="http://127.0.0.1:3301", USER_SERVICE_URL="http://127.0.0.1:3002",
        TENANT_SERVICE_URL="http://127.0.0.1:3302/api/v1", TICKET_ENGINE_URL="http://127.0.0.1:3010",
        BILLING_SERVICE_URL="http://127.0.0.1:3025", CORS_ORIGIN="http://127.0.0.1:3018",
        S3_ENDPOINT="http://127.0.0.1:9000", S3_BUCKET="nexusdesk-attachments", S3_FORCE_PATH_STYLE="true",
        NOTIFICATION_SERVICE_URL="http://127.0.0.1:3020", CUSTOMER_PORTAL_URL="http://127.0.0.1:3018",
        SLA_ENGINE_URL="http://127.0.0.1:3003", DEPARTMENT_SERVICE_URL="http://127.0.0.1:3007",
        TICKET_OUTBOX_DATABASE_URL=f"postgresql://ticket_outbox_relay:{key}@127.0.0.1:5432/ticket_engine?schema=ticket&connection_limit=4",
    )
    work = ["-v", f"{Path.cwd()}/desk:/repo:ro"]
    # Provision first. Do not race first-subscription metadata or rely on automatic topic creation.
    provision = companion("ticket-engine", ["node", "-e", TOPICS], options=[*work, "-w", "/repo"])
    ops.wait_ready(provision, "test", "-f", "/tmp/ready")
    print("Topics pre-provisioned", run("docker", "exec", provision, "cat", "/tmp/ready"), flush=True)
    jobs = {}
    for name in ("tenant", "user", "billing", "auth", "ticket-engine", "department", "sla-engine"):
        env = {}
        # Read only operator-defined service topology. Never copy a source password.
        for line in Path(f"env/{name}.env").read_text().splitlines():
            k, _, v = line.partition("=")
            if k == "DATABASE_URL":
                u = urlparse(v)
                env[k] = f"postgresql://app_user:{key}@127.0.0.1:5432{u.path}?{u.query}"
            elif k in values:
                env[k] = values[k]
            elif k in ("JWT_AUDIENCE", "JWT_ISSUER", "NODE_ENV", "PORT"):
                env[k] = v
            elif k.startswith("SAML_"):
                env[k] = "https://localhost.invalid/test"
            elif k.endswith(("_SECRET", "_KEY", "_TOKEN", "_KEY_ID", "_PASSWORD")):
                env[k] = values.setdefault(k, secrets.token_hex(32))
        env["PORT"] = {"tenant": "3302", "auth": "3301"}.get(name, env["PORT"])
        if verification and name in ("sla-engine", "billing", "ticket-engine"):
            env["TICKET_RECOVERY_PUBLIC_KEY"] = verification
            env["TICKET_RECOVERY_TENANT"] = "desk26"
        wd = "/repo/" + ("" if name == "ticket-engine" else "services/") + name
        client = Path.cwd() / "desk" / wd[6:] / ".qa/client"
        require(client.is_dir(), "missing client")
        main = "dist/src/main.js" if name == "sla-engine" else "dist/main.js"
        ident = companion(name, ["sh", "-ec", "node $1 || { touch /tmp/failure; sleep 90; }", "sh", main], env, [*work, "-w", wd,
                          "-v", f"{client}:/repo/node_modules/.prisma/client:ro"])
        jobs[name] = (ident, env["PORT"])
    for name, (ident, port) in jobs.items():
        print("Waiting", name, flush=True)
        ops.wait_ready(ident, "node", "-e", f"fetch('http://127.0.0.1:{port}/').then(()=>process.exit(0))")
    return jobs


TOPICS = r"""
const {Kafka} = require('kafkajs');
const {TOPICS} = require('@nexusdesk/shared');
(async()=>{
  const admin = new Kafka({brokers:['127.0.0.1:9092']}).admin();
  await admin.connect();
  const names = [...new Set([...Object.values(TOPICS), 'nexus.crm.leads', 'ticket.created.dlq', 'desk.recovery.sla-billing.v1', 'desk.recovery.sla-billing.v1.dlq'])];
  await admin.createTopics({waitForLeaders:true,topics:names.map(topic=>({topic,numPartitions:1,replicationFactor:1}))});
  const actual = await admin.listTopics();
  if(!names.every(t=>actual.includes(t))) throw Error('incomplete topic registry');
  await admin.disconnect();
  require('fs').writeFileSync('/tmp/ready',String(names.length));
  setInterval(()=>{},60000);
})();
"""


# Only runs in an isolated clone after actual outage and read checks.
# Emit no message bodies, signed grants, ids or credentials.
SEND = r"""
const {Kafka,logLevel}=require('kafkajs');
const assert=require('node:assert/strict');
const kafka=new Kafka({brokers:['127.0.0.1:9092'],logLevel:logLevel.NOTHING});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
(async () => {
 const phase=process.argv[1],p=kafka.producer(),admin=kafka.admin();
 await p.connect(); await admin.connect();
 const offsets=async topic=>BigInt((await admin.fetchTopicOffsets(topic))[0].high);
 const committed=async(topic,groupId)=>BigInt((await admin.fetchOffsets({groupId,topics:[topic]}))[0].partitions[0].offset);
 const settle=async (topic,groupId)=>{
   const high=await offsets(topic);
   let ack;
   for(let i=0;i<110;i++){
     ack=await committed(topic,groupId);
     if(ack===high)break;
     await pause(350);
   }
   assert.equal(ack,high,topic+' uncommitted offsets');
   console.log('PASS topic',topic,'group',groupId,'high',String(high),'lag 0');
 };
 const send=async (topic,tenantId,suffix,payload,version=1)=>{
   const e={eventType:topic,eventId:'drill-'+tenantId+'-'+suffix,tenantId,version,correlationId:'drill',
    timestamp:'2026-12-28T00:00:00.000Z',aggregateId:'qa-reordered',payload:{...payload,ticketId:'qa-reordered'}};
   await p.send({topic,messages:[{key:tenantId,value:JSON.stringify(e)}]});
 };
 if(phase==='early'){
   await settle('ticket.created','sla-ticket-created');
   await send('ticket.updated','desk26','resolve',{after:{status:'RESOLVED',resolvedAt:'2026-12-28T00:05:00.000Z'}});
   await send('ticket.commented','desk26','private',{authorType:'AGENT',isInternal:true,commentedAt:'2026-12-28T00:00:20.000Z'});
   for (const time of [3,1,3]) {
     await send('ticket.commented','desk26','comment-'+time,{authorType:'AGENT',isInternal:false,commentedAt:'2026-12-28T00:0'+time+':00.000Z'});
   }
   for(const topic of ['ticket.updated','ticket.commented'])await settle(topic,'sla-engine-group');
 } else {
   if(phase==='late'){
     await send('ticket.created','desk26','bad-version',{ticketId:'qa-incompatible'},999);
     await send('ticket.created','other31','create',{slaPolicyId:'other31',createdAt:'2026-12-28T00:00:00.000Z'});
   }
   for(const id of ['create','create','rewrapped']){
     await send('ticket.created','desk26',id,{slaPolicyId:process.argv[2],createdAt:'2026-12-28T00:00:00.000Z'});
   }
   if(phase==='verify'){
     await settle('ticket.created','sla-ticket-created');
     await settle('ticket.created','billing-service-usage');
     assert.equal(await offsets('ticket.created.dlq'),2n);
     const quarantine=kafka.consumer({groupId:'qa-dead-letter-read'});
     await quarantine.connect();
     await quarantine.subscribe({topic:'ticket.created.dlq',fromBeginning:true});
     const sinks=[];
     await quarantine.run({eachMessage:async ({message})=>{
       const envelope=JSON.parse(message.value.toString());
       const sla=envelope.eventType==='kafka.consumer.dlq';
       const source=(sla?envelope.payload:envelope).payload;
       sinks.push([sla?'sla':'billing',source?.eventId]);
     }});
     for(let i=0;i<60&&sinks.length<2;i++)await pause(250);
     await quarantine.disconnect();
     assert.deepEqual(sinks.sort(),[['billing','drill-desk26-bad-version'],['sla','drill-desk26-bad-version']]);
     console.log('PASS one incompatible event quarantined by each of SLA and Billing');
   }
 }
 await p.disconnect();await admin.disconnect();
})().catch(err=>{console.error(err.message);process.exit(1);});
"""


def replay_worker(pg, jobs, restart, policy):
    worker = jobs["sla-engine"][0]
    sender = jobs["ticket-engine"][0]

    def step(phase):
        print(run("docker", "exec", "-w", "/repo", sender, "node", "-e", SEND, phase, policy, timeout=60), flush=True)

    def check(statement, expected):
        require(sql(pg, "sla_engine", statement) == expected, "replay reconciliation mismatch: " + expected)

    sql(pg, "sla_engine", """INSERT INTO sla.sla_policies
        (id, tenant_id, name, response_time_minutes, resolution_time_minutes, escalation_levels, updated_at)
        VALUES ('other31','other31','Synthetic unrelated tenant',10,30,'[]'::jsonb,NOW())""")
    step("early")
    check("""SELECT count(*) FROM sla.sla_early_clocks WHERE tenant_id='desk26' AND ticket_id='qa-reordered'
        AND first_response_at='2026-12-28T00:01Z' AND resolved_at='2026-12-28T00:05Z'""","1")
    check("""SET ROLE app_user; SET app.current_tenant='other31';
        SELECT count(*) FROM sla.sla_early_clocks WHERE ticket_id='qa-reordered'""","0")
    require(run("docker", "inspect", worker, "--format", '{{index .Config.Labels "pilot"}}') == "resume29",
            "refusing to stop a non-clone")
    run("docker", "kill", worker)
    step("late")
    recovered = restart()
    ops.wait_ready(recovered, "node", "-e", "fetch('http://127.0.0.1:3003/').then(()=>process.exit(0))")
    step("verify")
    check("""SELECT count(*) FROM sla.sla_instances WHERE ticket_id='qa-reordered'""","2")
    check("""SELECT count(*) FROM sla.sla_instances WHERE tenant_id='desk26' AND ticket_id='qa-reordered'
        AND status='MET' AND first_response_at='2026-12-28 00:01' AND resolved_at='2026-12-28 00:05'""","1")
    check("""SELECT count(*) FROM sla.sla_instances WHERE tenant_id='other31' AND ticket_id='qa-reordered'
        AND policy_id='other31'""","1")
    check("SELECT count(*) FROM sla.sla_early_clocks WHERE ticket_id='qa-reordered'", "0")
    print("PASS crash after destination commit, delayed creation, private suppression, replay and unrelated tenant", flush=True)


def correction(pg, sender, signing):
    row = json.loads(sql(pg, "ticket_engine", """SELECT row_to_json(r) FROM (
        SELECT id, tenant_id, aggregate_id, event_type, status, correlation_id, payload,
        to_char(created_at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS occurred FROM ticket.outbox_events
        WHERE event_type='ticket.created' AND tenant_id='desk26' AND payload->>'subject'='Isolated correction'
    ) r"""))
    ticket = row["aggregate_id"]
    require(re.fullmatch("[A-Za-z0-9_-]{1,128}", ticket), "unexpected correction identifier")

    def verify_count(count):
        require(sql(pg, "sla_engine", f"SELECT count(*) FROM sla.sla_instances WHERE ticket_id='{ticket}'"
                    f" AND tenant_id='desk26' AND status='ACTIVE'") == count, "unexpected corrected SLA count")
        require(sql(pg, "billing", f"SELECT count(*) FROM billing.usage_source_receipts WHERE source_id='{ticket}'"
                    f" AND tenant_id='desk26' AND meter_key='tickets'") == count, "unexpected corrected usage count")

    verify_count("0")
    print(run("docker", "exec", "-i", "-w", "/repo", sender, "node", "scripts/acceptance/desk-correction.cjs",
              data=json.dumps({"row": row, "key": signing.decode()}).encode(), timeout=95), flush=True)
    verify_count("1")
    print("PASS authorized correction restored one SLA and one usage receipt", flush=True)


def exercise(combined=False, replay=False, correct=False, resident=False):
    require(not resident or combined, "--resident requires --combined")
    require(not correct or replay, "--correct requires --replay")
    require(not replay or combined, "--replay requires --combined")
    ops.capacity()
    source = ops.service("pg")
    targets = []
    key = secrets.token_hex(32)
    started = time.monotonic()
    try:
        pg = ops.spawn("pg", ["--tmpfs", "/var/lib/postgresql/data:rw,size=500m"],
                       {"POSTGRES_PASSWORD": secrets.token_hex(32)}, ["postgres"])
        targets.append(pg)
        ops.wait_ready(pg, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
        require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none", "network")
        sql(pg, "postgres", f"CREATE ROLE app_user LOGIN PASSWORD '{key}'; CREATE ROLE nexus_app; "
            "GRANT nexus_app TO app_user; CREATE ROLE ticket_outbox_relay; CREATE ROLE pilot26_relay;")
        sources = [("auth_service", ['"User"', '"UserRole"', '"Tenant"']),
                           ("crm_service", ops.TABLES["crm_service"] + ['"Lead"'])]
        if combined:
            for db in ("auth", "ticket_engine", "tenant", "billing", "user", "department", "sla_engine"):
                tables = sql(source, db, "SELECT format('%I.%I',table_schema,table_name) FROM information_schema.tables "
                             "WHERE table_type='BASE TABLE' AND table_schema NOT IN ('pg_catalog','information_schema') "
                             "AND table_name NOT LIKE '%migrations%' ORDER BY 1 LIMIT 2;").splitlines()
                require(tables, 'missing tables')
                sources.append((db, ops.TABLES.get(db, tables)))
        for db, tables in sources:
            original = ops.fingerprint(source, db, tables)
            archive = sp.check_output(["docker", "exec", source, "pg_dump", "-U", "postgres", "-Fc", db], timeout=45)
            run("docker", "exec", pg, "createdb", "-U", "postgres", db)
            run("docker", "exec", "-i", pg, "pg_restore", "--exit-on-error", "-U", "postgres",
                "-d", db, data=archive)
            require(original == ops.fingerprint(pg, db, tables), "fingerprints changed")
            print("PASS restored", db, len(tables), flush=True)

        sla_launch = []

        def companion(name, args, env=None, options=()):
            if name == 'sla-engine' and not sla_launch:
                sla_launch.extend([name, args, env, options])
            ops.capacity()
            image = run("docker", "inspect", ops.service(name), "--format", "{{.Image}}")
            cmd = ["docker", "run", "--rm", "-d", "--network", "container:" + pg, "--cpus", "1",
                   "--memory", "768m", "--memory-swap", "768m", "--label", "pilot=resume29", *options]
            env = env or {}
            for k in env:
                cmd.extend(["-e", k])
            ident = sp.check_output([*cmd, image, *args], env={**os.environ, **env}, timeout=15).decode().strip()
            targets.append(ident)
            print("isolated", name, ident[:12], flush=True)
            return ident

        companion("redis", ["redis-server", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction"])
        kafka = companion("kafka", ["sh", "-ec", """
            cp /etc/kafka/kraft/server.properties /tmp/qa.properties
            kafka-storage format -t "$(kafka-storage random-uuid)" -c /tmp/qa.properties
            kafka-server-start /tmp/qa.properties &
            child=$!
            while ! test -e /tmp/interrupt; do sleep 1; done
            kill -KILL "$child"
            wait "$child" || true
            touch /tmp/down
            while ! test -e /tmp/restart; do sleep 1; done
            exec kafka-server-start /tmp/qa.properties
        """], {"KAFKA_HEAP_OPTS": "-Xms128m -Xmx320m"}, ["--tmpfs", "/tmp:rw,size=360m,mode=1777"])
        ready = ["bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9092"]
        ops.wait_ready(kafka, *ready)
        if replay:
            for database, table in [("sla_engine","sla.sla_early_clocks"), ("billing","billing.usage_source_receipts")]:
                require(sql(pg, database, f"SELECT to_regclass('{table}')"), f"missing replay migration for {table}")
        if combined:
            verification = None
            if correct:
                signing = sp.check_output(["openssl", "genpkey", "-algorithm", "ED25519"])
                verification = sp.check_output(["openssl", "pkey", "-pubout", "-outform", "DER"], input=signing)
                verification = base64.b64encode(verification).decode()
                # Take over delivery for exactly one test creation. The harness sends its
                # incompatible version into the disposable broker after restart.
                sql(pg, "ticket_engine", """CREATE FUNCTION test_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
                    BEGIN NEW.status:='PUBLISHED'; NEW.published_at:=now(); RETURN NEW; END $$;
                    CREATE TRIGGER synthetic_delivery BEFORE INSERT ON ticket.outbox_events FOR EACH ROW
                    WHEN (NEW.tenant_id='desk26' AND NEW.event_type='ticket.created'
                        AND NEW.payload->>'subject'='Isolated correction') EXECUTE FUNCTION test_delivery();""")
            jobs = start_desk(pg, key, companion, verification)
        common = dict(HOST="127.0.0.1", NODE_ENV="development", REDIS_URL="redis://127.0.0.1:6379",
                      KAFKA_BROKERS="127.0.0.1:9092", KAFKA_BROKER="127.0.0.1:9092",
                      NODE_OPTIONS="--max-old-space-size=320", NEXUS_TENANT_ENFORCEMENT="on",
                      AUTH_JWKS_URL="http://127.0.0.1:3000/.well-known/jwks.json",
                      AUTH_SERVICE_URL="http://127.0.0.1:3000", CRM_SERVICE_URL="http://127.0.0.1:3001",
                      CORS_ORIGIN="http://127.0.0.1:3000", JWT_SECRET=secrets.token_hex(32),
                      JWT_REFRESH_SECRET=secrets.token_hex(32), INTERNAL_SERVICE_TOKEN=secrets.token_hex(32),
                      ENCRYPTION_MASTER_KEY=secrets.token_hex(32))
        for name, port in [("auth", 3000), ("crm", 3001)]:
            db = f"postgresql://app_user:{key}@127.0.0.1:5432/{name}_service"
            env = dict(common, PORT=str(port), DATABASE_URL=db)
            env[name.upper() + "_DATABASE_URL"] = db
            if name == "crm":
                env["CRM_HTTP_ONLY"] = "true"
            replica = companion(name + "-service", ["node", "dist/index.js"], env,
                                ["-v", f"{Path.cwd()}/crm:/app:ro", "-w", f"/app/services/{name}-service"])
            ops.wait_ready(replica, "node", "-e",
                           f"fetch('http://127.0.0.1:{port}/health').then(r=>process.exit(r.ok?0:1))")
            if name == "auth":
                auth = replica
        print("HTTP ready seconds", round(time.monotonic()-started, 1), flush=True)
        ops.capacity()

        def counts():
            return list(map(int, sql(pg, "crm_service", """
                SELECT count(*) FROM "Lead";
            """).splitlines()))

        before = counts()
        usages = "SELECT COALESCE(SUM(quantity),0) FROM billing.usage_meters WHERE tenant_id='desk26' AND meter_key='tickets'"
        if replay:
            prior_usage = int(sql(pg, "billing", usages))
        population = []
        if resident:
            import desk_resident
            population = desk_resident.sessions(pg, auth, ops)
        client = sp.Popen(["docker", "exec", "-i", replica, "node", "--input-type=module", "-e", PROBE, "combined" if combined else "crm"],
                          stdin=sp.PIPE, stdout=sp.PIPE, text=True)
        client.stdin.write(json.dumps({
            "correct": correct, "batches": 13 if replay else 4, "population": population,
            "password": Path("keys/test-password").read_text().strip(),
            "accounts": sql(pg, "crm_service", """SELECT id FROM "Account" WHERE "tenantId"='crm26'""").splitlines(),
            "tickets": sql(pg, "ticket_engine", "SELECT id FROM ticket.tickets WHERE tenant_id='desk26'").splitlines()
            if combined else [],
        }))
        client.stdin.close()
        ticket = None
        for line in client.stdout:
            ops.capacity()
            print(line.strip(), flush=True)
            if "p95 p99 ms" in line:
                values = run("docker", "stats", "--no-stream", "--format", "{{.CPUPerc}} {{.MemUsage}}", *targets)
                print("CPU memory at phase boundary (launch order)", values.splitlines(), flush=True)
            if line.strip() == "interrupt":
                failure_time = time.monotonic()
                run("docker", "exec", kafka, "touch", "/tmp/interrupt")
                ops.wait_ready(kafka, "test", "-e", "/tmp/down")
                run("docker", "exec", replica, "touch", "/tmp/down")
            if line.startswith("persisted "):
                ticket = line.strip().split()[1]
                require(re.fullmatch("[a-zA-Z0-9_-]{1,128}", ticket), "unexpected identifier")
                require(sql(pg, "ticket_engine", f"SELECT count(*) FROM ticket.outbox_events WHERE "
                            f"aggregate_id='{ticket}' AND tenant_id='desk26' AND event_type='ticket.created' "
                            "AND published_at IS NULL") == "1", "outbox not pending")
                print("PASS single pending ticket event during outage", flush=True)
            if line.strip() == "restart":
                run("docker", "exec", kafka, "touch", "/tmp/restart")
                ops.wait_ready(kafka, *ready)
                print("Interruption seconds", round(time.monotonic() - failure_time, 1), flush=True)
                run("docker", "exec", replica, "touch", "/tmp/up")
        require(client.wait(timeout=10) == 0, "client failed")
        if resident:
            desk_resident.check(pg, ops)
        require(counts() == [x+1 for x in before], "expected exactly one new lead")
        if combined:
            require(bool(ticket), "interrupted write missing")
            require(sql(pg, "sla_engine", f"SELECT count(*) FROM sla.sla_instances WHERE tenant_id='desk26' "
                        f"AND ticket_id='{ticket}' AND status='ACTIVE'") == "1", "missing SLA or duplicate")
            require(sql(pg, "ticket_engine", f"SELECT count(*) FROM ticket.outbox_events WHERE aggregate_id='{ticket}' "
                        "AND tenant_id='desk26' AND event_type='ticket.created' AND status='PUBLISHED' "
                        "AND published_at IS NOT NULL") == "1", "outbox did not drain")
            print("PASS exactly one published Desk ticket and one active SLA")
            if replay:
                policy = sql(pg, "sla_engine", f"SELECT policy_id FROM sla.sla_instances WHERE tenant_id='desk26' AND ticket_id='{ticket}'")
                replay_worker(pg, jobs, lambda: companion(*sla_launch), policy)
                require(int(sql(pg, "billing", usages)) == prior_usage + 2,
                        "usage mismatch after one outage case and one reordered case")
                print("PASS usage billed once per distinct source even on re-enveloped delivery")
                if correct:
                    correction(pg, jobs["ticket-engine"][0], signing)
                    require(int(sql(pg, "billing", usages)) == prior_usage + 3, "recovery changed usage twice")
        # The lead writer uses direct publication rather than the mutation extension.
        # Read the fresh broker, which cannot contain any pre-recovery leads.
        newest = sql(pg, "crm_service", """SELECT id FROM "Lead" WHERE "tenantId"='crm26'
                         ORDER BY "createdAt" DESC LIMIT 1""")
        # The bounded console consumer logs TimeoutException after five idle
        # seconds at end of stream. A nonzero exit, no event, mismatched event
        # or duplicate still fails this check.
        output = run("docker", "exec", "-e", "KAFKA_HEAP_OPTS=-Xms48m -Xmx96m", kafka,
                     "kafka-console-consumer", "--bootstrap-server", "localhost:9092",
                     "--topic", "nexus.crm.leads", "--from-beginning", "--timeout-ms", "5000")
        created = [e for e in map(json.loads, output.splitlines()) if e.get("type") == "lead.created"]
        require(len(created) == 1 and created[0].get("tenantId") == "crm26" and
                created[0].get("payload", {}).get("leadId") == newest, "creation event missing or duplicate")
        print("PASS one new lead and one creation event")
        print("Total seconds", round(time.monotonic()-started, 1))
    finally:
        for ident in reversed(targets):
            sp.run(["docker", "rm", "-fv", ident], timeout=15, stdout=sp.DEVNULL)


PROBE = r"""
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
const {password,accounts,tickets,batches,correct,population} = JSON.parse(await new Response(process.stdin).text());
const roles = ['sales_rep','seller27','sales_manager','admin','super_admin','customer_success','finance','marketing','read_only','manager1'];
const call = async (port, path, token, data) => {
  const res = await fetch('http://127.0.0.1:'+port+'/api/v1/'+path, {
    method:data?'POST':'GET', redirect:'error',signal:AbortSignal.timeout(12000),
    headers:{...(path==='leads'?{'idempotency-key':'resume29'}:{}),...(token?{authorization:'Bearer '+token}:{}),...(data?{'content-type':'application/json'}:{})},
    body:data?JSON.stringify(data):undefined,
  });
  const body = await res.json();
  return [res.status, body.data, body.error?.code];
};
const tokens = [], identities = new Set();
for(const role of roles) {
  const [status,data] = await call(3000,'auth/login',null,{email:role+'@example.test',password,workspaceSlug:'crm26'});
  assert.equal(status,200,'login '+role+' '+status);
  const token=data.accessToken, claims=JSON.parse(Buffer.from(token.split('.')[1],'base64url'));
  assert.equal(claims.tenantId,'crm26');
  identities.add(claims.sub); tokens.push(token);
}
assert.equal(identities.size,roles.length);
console.log('Distinct sign-ins', identities.size);
const combined=process.argv[1]==='combined';
const deskTokens=[];
const desk=async(port,path,token,data)=>{
  const res=await fetch('http://127.0.0.1:'+port+path,{
    method:data?'POST':'GET', redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{...(token?{authorization:'Bearer '+token,'x-tenant-id':'desk26'}:{}),'content-type':'application/json'},
    body:data?JSON.stringify(data):undefined,
  });
  assert.ok(res.ok,port+' '+path+' '+res.status);
  return JSON.parse((await res.text()) || 'null');
};
let policy, ticket;
if(combined) {
  for(const role of ['TEAM_LEAD','AGENT','MANAGER']) {
    const x=await desk(3301,'/v1/auth/login',null,{email:role.toLowerCase()+'@example.test',tenantId:'desk26',password});
    assert.equal(x.user.tenantId,'desk26');
    assert.equal(x.user.role,role);
    identities.add(x.user.id);
    deskTokens.push(x.tokens.accessToken);
  }
  assert.equal(identities.size,13);
  policy=await desk(3003,'/api/v1/sla/policies',deskTokens[2],{name:'Isolated recovery',
    responseTimeMinutes:10,resolutionTimeMinutes:30,scope:'TENANT',
    escalationLevels:[{level:1,name:'Synthetic breach',actionType:'notify',params:{},delayMinutes:0}]});
  assert.ok(policy.id);
  console.log('Joined Desk identities',deskTokens.length);
}
const exercise=async phase=>{
  const values=[];
  if(population.length){
    assert.equal(population.length+identities.size,500);
    const samples=[];
    for(let offset=0;offset<population.length;offset+=8){
      const started=performance.now();
      const batch=population.slice(offset,offset+8);
      const times=await Promise.all(batch.map(async (token,j)=>{
        const n=String(offset+j+1).padStart(20,'0');
        const begin=performance.now();
        const [status,row]=await call(3001,'accounts/cac33'+n,token);
        assert.equal(status,200,'fixture read returned '+status);
        assert.equal(row.id,'cac33'+n);
        assert.equal(row.ownerId,'cqa33'+n);
        return Math.ceil(performance.now()-begin);
      }));
      samples.push(...times);
      if(offset%80===0)console.log('resident progress',phase,samples.length);
      assert.ok(Math.max(...times)<4000,'resident latency ceiling exceeded');
      await pause(Math.max(0,500-(performance.now()-started)));
    }
    samples.sort((a,b)=>a-b);
    console.log('resident',phase,'reads',samples.length,'errors 0 p95 p99',
      ...[.95,.99].map(p=>samples[Math.ceil(samples.length*p)-1]));
  }
  for(let batch=0;batch<batches;batch++) {
  values.push(...await Promise.all([...tokens,...deskTokens].map(async(token,i)=>{
    const start=performance.now();
    if(i>=tokens.length){
      const page=await desk(3010,'/api/v1/tickets?limit=5',token);
      assert.ok(Array.isArray(page.data));
      assert.ok(page.data.length && page.data.every(x=>tickets.includes(x.id)));
      return Math.ceil(performance.now()-start);
    }
    const [status, data]=await call(3001,'accounts',token);
    assert.equal(status,200,'read '+roles[i]+' '+status);
    assert.ok(Array.isArray(data.data));
    assert.ok(data.data.every(row=>accounts.includes(row.id)));
    return Math.ceil(performance.now()-start);
  })));
  await pause(1000);
  }
  for(const [name,deskOnly] of [['crm26',false],['desk26',true]]) {
    const samples=values.filter((_,i)=>(i%(tokens.length+deskTokens.length)>=tokens.length)===deskOnly).sort((a,b)=>a-b);
    if(samples.length) console.log(name,phase,'reads',samples.length,'errors 0 p95 p99',...[.95,.99].map(p=>samples[Math.ceil(samples.length*p)-1]));
  }
  values.sort((a,b)=>a-b);
  console.log(phase,'reads',values.length,'p95 p99 ms',...[.95,.99].map(p=>values[Math.ceil(values.length*p)-1]));
};
const signal=async (event,path)=>{
  console.log(event);
  for(let n=0;n<1500&&!existsSync(path);n++) await pause(100);
  assert.ok(existsSync(path));
};
await exercise('restored');
await signal('interrupt','/tmp/down');
if(combined){
  ticket=await desk(3010,'/api/v1/tickets',deskTokens[0],{
    subject:'Synthetic isolated interruption',description:'Proof of service recovery',
    requesterId:'buyer1',requesterEmail:'buyer1@example.test',groupId:'synthetic',
    assigneeId:'team29-AGENT',slaPolicyId:policy.id});
  assert.ok(ticket.id); tickets.push(ticket.id);
  console.log('persisted',ticket.id);
  if(correct){
    const repair=await desk(3010,'/api/v1/tickets',deskTokens[0],{
      subject:'Isolated correction',description:'Controlled quarantine test',
      requesterId:'buyer1',requesterEmail:'buyer1@example.test',groupId:'synthetic',
      assigneeId:'team29-AGENT',slaPolicyId:policy.id});
    assert.ok(repair.id); tickets.push(repair.id);
  }
}
await exercise('broker-down');
await signal('restart','/tmp/up');
if(combined){
  const t=performance.now();
  let instance;
  for(let i=0;i<90;i++){
    try {
      instance=await desk(3003,'/api/v1/sla/instances/ticket/'+ticket.id,deskTokens[0]);
      if(instance?.status==='ACTIVE') break;
    }catch(e){ if(!e.message.endsWith('404')) throw e; }
    await pause(1000);
  }
  assert.equal(instance?.status,'ACTIVE');
  assert.equal(instance.ticketId,ticket.id);
  assert.equal(instance.policyId,policy.id);
  console.log('PASS broker restart to active SLA ms',Math.round(performance.now()-t));
}
await exercise('resumed');
const firstName='Resume',lastName='Pilot',email='resume'+Date.now()+'@example.test';
const [status,lead,code]=await call(3001,'leads',tokens[1],{firstName,lastName,email,ownerId:'creppilot2700000000000001'});
assert.ok([200,201].includes(status),'write '+status+' '+code);
const [second, replay]=await call(3001,'leads',tokens[1],{firstName,lastName,email,ownerId:'creppilot2700000000000001'});
assert.ok(second===status && replay.id===lead.id);
const [read,detail]=await call(3001,'leads/'+lead.id,tokens[1]);
assert.equal(read,200);
assert.ok(detail.email===email);
console.log('PASS post-restart seller write and read');
"""

if __name__ == "__main__":
    require(os.getenv("NEXUS_ACCEPTANCE") == "pilot26" and Path.cwd() == Path("/srv/nexus-accept-450-9"),
            "isolated deployment required")
    os.umask(0o077)
    exercise("--combined" in sys.argv, "--replay" in sys.argv, "--correct" in sys.argv, "--resident" in sys.argv)
