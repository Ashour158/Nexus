"""Disconnect during a pending estimate and rotate to a second live Desk tenant.

Use only with the network-disabled pilot restore. Requires the sibling recovery,
operations, authority, pair, approve and probe files on the isolated host.
No credentials are copied from the production environment.
"""

from tempfile import TemporaryDirectory
import importlib.util
import json
import re
import os
from pathlib import Path
import secrets
import subprocess as sp
import time
from concurrent.futures import ThreadPoolExecutor

spec = importlib.util.spec_from_file_location("ops", Path(__file__).with_name("desk-operations.py"))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)
run, sql, require = ops.run, ops.sql, ops.require


loader = importlib.util.spec_from_file_location("recovery", Path(__file__).with_name("desk-recovery.py"))
recovery = importlib.util.module_from_spec(loader)
loader.loader.exec_module(recovery)


def exercise(tmp):
    ops.capacity()
    source = ops.service("pg")
    targets = []
    key = secrets.token_hex(32)
    try:
        pg = ops.spawn(
            "pg",
            ["--tmpfs", "/var/lib/postgresql/data:rw,size=500m"],
            {"POSTGRES_PASSWORD": secrets.token_hex(32)},
            ["postgres"],
        )
        targets.append(pg)
        ops.wait_ready(pg, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
        require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none", "network")
        sql(
            pg,
            "postgres",
            f"CREATE ROLE app_user LOGIN PASSWORD '{key}'; CREATE ROLE nexus_app; "
            "GRANT nexus_app TO app_user; CREATE ROLE ticket_outbox_relay; CREATE ROLE pilot26_relay;",
        )
        sources = [
            ("auth_service", ['"User"', '"UserRole"', '"Tenant"']),
            ("crm_service", ops.TABLES["crm_service"] + ['"Lead"']),
        ]
        sources.append(("finance_service", ['"ServiceEstimate"']))
        for db in ("auth", "ticket_engine", "tenant", "billing", "user", "department", "sla_engine"):
            tables = sql(
                source,
                db,
                "SELECT format('%I.%I',table_schema,table_name) FROM information_schema.tables "
                "WHERE table_type='BASE TABLE' AND table_schema NOT IN ('pg_catalog','information_schema') "
                "AND table_name NOT LIKE '%migrations%' ORDER BY 1 LIMIT 2;",
            ).splitlines()
            require(tables, "missing tables")
            sources.append((db, ops.TABLES.get(db, tables)))
        for db, tables in sources:
            original = ops.fingerprint(source, db, tables)
            archive = sp.check_output(
                ["docker", "exec", source, "pg_dump", "-U", "postgres", "-Fc", db], timeout=45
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

        def companion(name, args, env=None, options=()):
            ops.capacity()
            image = run("docker", "inspect", ops.service(name), "--format", "{{.Image}}")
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
                "pilot=pair31",
                *options,
            ]
            env = env or {}
            for k in env:
                cmd.extend(["-e", k])
            ident = (
                sp.check_output([*cmd, image, *args], env={**os.environ, **env}, timeout=15).decode().strip()
            )
            targets.append(ident)
            print("isolated", name, ident[:12], flush=True)
            return ident

        companion("redis", ["redis-server", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction"])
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
            {"KAFKA_HEAP_OPTS": "-Xms128m -Xmx320m"},
            ["--tmpfs", "/tmp:rw,size=360m,mode=1777"],
        )
        ready = ["bash", "-ec", "exec 3<>/dev/tcp/127.0.0.1/9092"]
        ops.wait_ready(kafka, *ready)
        sql(
            pg,
            "tenant",
            """INSERT INTO tenant.tenants(id,slug,name,updated_at,is_sandbox)
            VALUES ('qaqueue26','queue31','Queue acceptance',now(),true);""",
        )
        pending = json.loads(
            sql(
                pg,
                "finance_service",
                """SELECT json_build_object('source',"deskSource",'accountId',"accountId")
          FROM "ServiceEstimate" WHERE "tenantId"='crm26' AND "deskSource" IS NOT NULL
          AND "approvedAt" IS NULL AND "deskSource"->>'epoch'='1' LIMIT 1""",
            )
        )
        case = pending["source"]["caseId"]
        require(re.fullmatch("[A-Za-z0-9_-]+", case), "invalid source")
        buyers = [
            json.loads(
                sql(
                    pg,
                    "ticket_engine",
                    f"""SELECT json_build_object('tenantId',tenant_id,
          'requesterId',requester_id,'requesterEmail',requester_email) FROM ticket.tickets
          WHERE {condition} LIMIT 1""",
                )
            )
            for condition in (f"id='{case}'", "tenant_id='qaqueue26'")
        ]
        evidence = [("finance_service", ['"ServiceEstimate"']), ("ticket_engine", ["ticket.tickets"])]
        before = [ops.fingerprint(pg, db, tables) for db, tables in evidence]
        qa = Path(__file__).resolve().parent
        fixture = companion(
            "crm-service",
            ["sleep", "360"],
            {"NEXUS_PAIR_FIXTURE": "network-disabled"},
            ["-v", f"{qa}:/qa:ro", "-w", "/qa"],
        )
        bundles = json.loads(
            run(
                "docker",
                "exec",
                "-i",
                fixture,
                "node",
                "desk-test-authority.mjs",
                data=json.dumps(dict(**pending, buyers=buyers)).encode(),
            )
        )
        cert = tmp / "tls.crt"
        pem = tmp / "tls.key"
        sp.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=127.0.0.1",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-out",
                str(cert),
                "-keyout",
                str(pem),
            ],
            check=True,
            stderr=sp.DEVNULL,
        )

        def with_peer(name, args, env=None, options=()):
            if name != "ticket-engine" or not env:
                return companion(name, args, env, options)
            for index, bundle in enumerate(bundles):
                settings = dict(
                    env,
                    PORT=str(3010 + 100 * index),
                    NEXUS_CRM_BRIDGE=json.dumps(bundle["desk"]),
                    NEXUS_DESK_ROSTER_PATH="/tmp/pair31.json",
                    QA_ROSTER=json.dumps(bundle["roster"]),
                )
                shell = ["sh", "-ec", 'umask 077; printf %s "$QA_ROSTER" > /tmp/pair31.json; exec "$@"', "sh"]
                peer = companion(name, [*shell, *args], settings, options)
                if not index:
                    main = peer
                else:
                    ops.wait_ready(
                        peer, "node", "-e", "fetch('http://127.0.0.1:3110/').then(()=>process.exit(0))"
                    )
            return main

        recovery.start_desk(pg, key, with_peer)
        common = dict(
            HOST="127.0.0.1",
            NODE_ENV="development",
            REDIS_URL="redis://127.0.0.1:6379",
            KAFKA_BROKERS="127.0.0.1:9092",
            KAFKA_BROKER="127.0.0.1:9092",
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
        for name, port in [("auth", 3000), ("crm", 3001)]:
            db = f"postgresql://app_user:{key}@127.0.0.1:5432/{name}_service"
            env = dict(common, PORT=str(port), DATABASE_URL=db)
            env[name.upper() + "_DATABASE_URL"] = db
            if name == "crm":
                env["CRM_HTTP_ONLY"] = "true"
            env.update(NODE_EXTRA_CA_CERTS="/tmp/ca.crt", NEXUS_PAIR_FIXTURE="network-disabled")
            replica = companion(
                name + "-service",
                ["node", "dist/index.js"],
                env,
                [
                    "-v",
                    f"{cert}:/tmp/ca.crt:ro",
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

        payload = dict(
            bundles=bundles,
            pending=pending,
            password=Path("keys/test-password").read_text().strip(),
            cert=cert.read_text(),
            key=pem.read_text(),
        )

        def run_probe():
            return sp.run(
                [
                    "docker",
                    "exec",
                    "-i",
                    replica,
                    "node",
                    "--input-type=module",
                    "-e",
                    (qa / "desk-repair-probe.mjs").read_text(),
                ],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                timeout=75,
            )

        with ThreadPoolExecutor(max_workers=1) as executor:
            task = executor.submit(run_probe)
            while not task.done():
                if (
                    sp.run(["docker", "exec", replica, "test", "-f", "/tmp/needs-plan"], timeout=5).returncode
                    == 0
                ):
                    sql(
                        pg,
                        "billing",
                        """INSERT INTO billing.billing_subscriptions
                      (id, tenant_id, plan_id, status, current_period_start,current_period_end,updated_at)
                      VALUES ('plan31-qa','qaqueue26','plan-pilot26','active',now()-interval '1 minute',now()+interval '1 hour',now())""",
                    )
                    run("docker", "exec", replica, "touch", "/tmp/plan-ready")
                    break
                time.sleep(0.5)
            result = task.result()
        print(*(line for line in result.stdout.splitlines() if line.startswith("PASS")), sep="\n")
        if result.returncode:
            print(result.stderr[-700:])
            raise RuntimeError("re-pair probe failed")
        require(before == [ops.fingerprint(pg, db, tables) for db, tables in evidence], "local state changed")
        print("PASS pending estimate and both tenant ticket fingerprints unchanged")
    finally:
        for ident in reversed(targets):
            sp.run(["docker", "rm", "-fv", ident], timeout=15, stdout=sp.DEVNULL)


if __name__ == "__main__":
    require(
        os.getenv("NEXUS_ACCEPTANCE") == "pilot26" and Path.cwd() == Path("/srv/nexus-accept-450-9"),
        "disposable pilot only",
    )
    with TemporaryDirectory() as path:
        exercise(Path(path))
