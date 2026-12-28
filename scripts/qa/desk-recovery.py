"""Isolated sign-in and write recovery. Invoke alongside desk-operations.py.
NEXUS_ACCEPTANCE=pilot26 python3 app/desk-recovery.py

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

spec = importlib.util.spec_from_file_location("ops", Path(__file__).with_name("desk-operations.py"))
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
        pg = ops.spawn("pg", ["--tmpfs", "/var/lib/postgresql/data:rw,size=500m"],
                       {"POSTGRES_PASSWORD": secrets.token_hex(32)}, ["postgres"])
        targets.append(pg)
        ops.wait_ready(pg, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
        require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none", "network")
        sql(pg, "postgres", f"CREATE ROLE app_user LOGIN PASSWORD '{key}'; CREATE ROLE nexus_app; "
            "GRANT nexus_app TO app_user; CREATE ROLE ticket_outbox_relay; CREATE ROLE pilot26_relay;")
        for db, tables in [("auth_service", ['"User"', '"UserRole"', '"Tenant"']),
                           ("crm_service", ops.TABLES["crm_service"] + ['"Lead"'])]:
            original = ops.fingerprint(source, db, tables)
            archive = sp.check_output(["docker", "exec", source, "pg_dump", "-U", "postgres", "-Fc", db], timeout=45)
            run("docker", "exec", pg, "createdb", "-U", "postgres", db)
            run("docker", "exec", "-i", pg, "pg_restore", "--exit-on-error", "-U", "postgres",
                "-d", db, data=archive)
            require(original == ops.fingerprint(pg, db, tables), "fingerprints changed")
            print("PASS restored", db, len(tables), flush=True)

        def companion(name, args, env=None, options=()):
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
        """], {"KAFKA_HEAP_OPTS": "-Xms128m -Xmx192m"}, ["--tmpfs", "/tmp:rw,size=200m,mode=1777"])
        ready = ["bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9092"]
        ops.wait_ready(kafka, *ready)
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
        print("HTTP ready seconds", round(time.monotonic()-started, 1), flush=True)
        ops.capacity()

        def counts():
            return list(map(int, sql(pg, "crm_service", """
                SELECT count(*) FROM "Lead";
            """).splitlines()))

        before = counts()
        client = sp.Popen(["docker", "exec", "-i", replica, "node", "--input-type=module", "-e", PROBE],
                          stdin=sp.PIPE, stdout=sp.PIPE, text=True)
        client.stdin.write(Path("keys/test-password").read_text())
        client.stdin.close()
        for line in client.stdout:
            ops.capacity()
            print(line.strip(), flush=True)
            if line.strip() == "interrupt":
                values = run("docker", "stats", "--no-stream", "--format", "{{.CPUPerc}} {{.MemUsage}}", *targets)
                print("CPU memory at interruption (pg redis kafka auth crm)", values.splitlines(), flush=True)
                run("docker", "exec", kafka, "touch", "/tmp/interrupt")
                ops.wait_ready(kafka, "test", "-e", "/tmp/down")
                run("docker", "exec", replica, "touch", "/tmp/down")
            if line.strip() == "restart":
                run("docker", "exec", kafka, "touch", "/tmp/restart")
                ops.wait_ready(kafka, *ready)
                run("docker", "exec", replica, "touch", "/tmp/up")
        require(client.wait(timeout=10) == 0, "client failed")
        require(counts() == [x+1 for x in before], "expected exactly one new lead")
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
const password = (await new Response(process.stdin).text()).trim();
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
const exercise=async phase=>{
  const values=[];
  for(let batch=0;batch<4;batch++) {
  values.push(...await Promise.all(tokens.map(async(token,i)=>{
    const start=performance.now();
    const [status, data]=await call(3001,'accounts',token);
    assert.equal(status,200,'read '+roles[i]+' '+status);
    assert.ok(Array.isArray(data.data));
    assert.ok(data.data.every(row=>!row.tenantId||row.tenantId==='crm26'));
    return Math.ceil(performance.now()-start);
  })));
  await pause(1000);
  }
  values.sort((a,b)=>a-b);
  console.log(phase,'reads',values.length,'p95 p99 ms',...[.95,.99].map(p=>values[Math.ceil(values.length*p)-1]));
};
const signal=async (event,path)=>{
  console.log(event);
  for(let n=0;n<450&&!existsSync(path);n++) await pause(100);
  assert.ok(existsSync(path));
};
await exercise('restored');
await signal('interrupt','/tmp/down');
await exercise('broker-down');
await signal('restart','/tmp/up');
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
    exercise()
