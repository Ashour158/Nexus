"""Private pilot checks. Run from the disposable pilot directory, never against production.

NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py load
NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py ramp
NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py broker
NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py restore
NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py staggered

Read-only on source data except ordinary authentication events. Never print tokens or rows.

The ramp represents 500 two-read visits sharing eight independently signed-in personas.
It never proves 500 simultaneous sessions. For that gate use a dedicated production-sized
stack with isolated Kafka and synthetic accounts in multiple tenants. Pace logins within
unchanged throttles, rotate expiring access normally and verify 500 distinct live sessions
before measuring. Pre-agree latency, tenant lag, RPO/RTO and abort limits. Run mixed writes
and reads during worker and broker interruptions, then verify consumer effects per tenant.

Here only a disposable broker is interrupted. A synthetic sink validates envelopes and
quarantine. The offline restore exercises the reconciliation gate on the same host.
Snapshot imports use the restore owner. Temporary row triggers freeze the cohort before
each direction change. The application role writes a new Desk reply and probes both
sides before and after backout. Private evidence stays bound to the restored comment
in an offline archive. Keep the source quiet while capturing snapshots.

Use desk-recovery.py --combined for password logins, resumed writes and SLA subscription.
Independent infrastructure, key custody and production writer cutover remain open.
"""
import concurrent.futures as futures
import hashlib
import json
import math
import os
from pathlib import Path
import secrets
import subprocess as sp
import sys
import time
import urllib.error
import urllib.request


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def run(*cmd, data=None, timeout=45):
    return sp.check_output(cmd, input=data, timeout=timeout).decode().strip()


def service(name):
    ident = run("docker", "compose", "ps", "-q", name)
    project = run("docker", "inspect", ident, "--format",
                  '{{index .Config.Labels "com.docker.compose.project"}}')
    require(project == "nxaccept450", "wrong compose project")
    return ident


class LocalOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(port, path, auth=None, payload=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), LocalOnly)
    headers = {"Content-Type": "application/json"}
    if auth:
        headers["Authorization"] = "Bearer " + auth
    if port == 57400:
        headers["x-tenant-id"] = "desk26"
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}",
                                 data=json.dumps(payload).encode() if payload else None,
                                 headers=headers)
    try:
        response = opener.open(req, timeout=8)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, json.load(response)


def capacity():
    free = int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
    require(free > 3 * 1024 * 1024 and os.getloadavg()[0] < os.cpu_count() * .8,
            "shared host busy, stopping probe")


def auth(port, role):
    data = dict(email=role + "@example.test", password=Path("keys/test-password").read_text().strip())
    if port == 57300:
        status, body = request(port, "/api/v1/auth/login", payload=dict(data, workspaceSlug="crm26"))
        require(status == 200, f"CRM auth {status}")
        return body["data"]["accessToken"]
    status, body = request(port, "/v1/auth/login", payload=dict(data, tenantId="desk26"))
    require(status == 200 and body["user"]["tenantId"] == "desk26", f"Desk auth {status}")
    return body["tokens"]["accessToken"]


def resources(names):
    ids = [service(name) for name in names]
    values = run("docker", "stats", "--no-stream", "--format", "{{.CPUPerc}} {{.MemUsage}}", *ids)
    return dict(zip(names, values.splitlines()))


def load(ramp=False):
    # Logical visitors share eight authorized personas. No burst of password attempts.
    # Two requests per visitor. At most eight outstanding reads at 16/s during the ramp.
    paths = [
        (57301, "customer_success", "/api/v1/accounts/acme26/desk?contactId=salma26", 200),
        (57301, "sales_manager", "/api/v1/accounts/acme26/desk?contactId=rana26", 200),
        (57301, "sales_rep", "/api/v1/accounts/acme26/desk?contactId=salma26", 403),
        (57301, "admin", "/api/v1/accounts/acme26/desk?contactId=outsider", 403),
        (57400, "agent", "/api/v1/tickets/stats/dashboard", 200),
        (57400, "team_lead", "/api/v1/tickets/volume?days=7", 200),
        (57400, "read_only_auditor", "/api/v1/tickets?limit=5", 200),
        (57400, "customer", "/api/v1/tickets?limit=5", 403),
    ]
    tokens = {role: auth(57300 if port == 57301 else 57401, role) for port, role, _, _ in paths}
    measurements = {role: [] for role in tokens}
    failures = []

    def sample(item):
        port, role, path, expected = item
        before = time.monotonic()
        status, body = request(port, path, auth=tokens[role])
        elapsed = round((time.monotonic() - before) * 1000, 1)
        value = body.get("data", body) if isinstance(body, dict) else body
        valid = status == expected
        if valid and status == 403:
            valid = "data" not in body and "cases" not in body
        elif valid and role in ("customer_success", "sales_manager"):
            valid = value.get("accountId") == "acme26" and (
                value.get("total") == 0 if role == "sales_manager" else value.get("total", 0) > 0)
        elif valid and role == "agent":
            valid = value.get("openCount", -1) >= 0
        elif valid and role == "team_lead":
            valid = len(value) == 7
        elif valid and role == "read_only_auditor":
            valid = 0 < len(value) <= 5 and all(t.get("tenantId", "desk26") == "desk26" for t in value)
        return role, status, valid, elapsed

    start = time.monotonic()
    stages = [(2, 20), (4, 80), (8, 400)] if ramp else [(8, 240)]
    cursor = 0
    for width, visitors in stages:
        capacity()
        samples = []
        with futures.ThreadPoolExecutor(max_workers=width + 1) as pool:
            metrics = pool.submit(resources, ["crm-service", "ticket-engine", "pg", "kafka"])
            for _ in range(visitors // width):
                cohort = [paths[(cursor + i) % len(paths)] for i in range(width)]
                cursor += width
                for _read in range(2 if ramp else 1):
                    capacity()
                    before = time.monotonic()
                    for role, status, valid, elapsed in pool.map(sample, cohort):
                        measurements[role].append(elapsed)
                        samples.append(elapsed)
                        if not valid:
                            failures.append((role, status))
                    require(not failures, f"unexpected status or content {failures}")
                    require(max(samples[-width:]) < 4000, "latency ceiling exceeded")
                    time.sleep(max(0, (.5 if ramp else 1/3) - (time.monotonic() - before)))
            print("during load", metrics.result())
        print("workers", width, "visitors", visitors, "checks", len(samples),
              "p95 p99 ms", *(sorted(samples)[math.ceil(len(samples)*p)-1] for p in (.95, .99)))
    print("elapsed seconds", round(time.monotonic() - start, 1), "unexpected", failures)
    for role, values in measurements.items():
        print(role, len(values), "p50 p95 p99 ms",
              *(sorted(values)[math.ceil(len(values)*p)-1] for p in (.5, .95, .99)))
    require(cursor == (500 if ramp else 240), "incomplete workload")
    require(not failures, "unexpected result")


TABLES = {
    "ticket_service": ['"Ticket"', '"TicketComment"', '"TicketServiceEntry"', '"ServiceWorkAuthorization"',
                       '"ServiceLaborReview"', '"CsatSurvey"', '"OutboxMessage"'],
    "ticket_engine": ["ticket.tickets", "ticket.ticket_threads", "ticket.ticket_attachments",
                      "ticket.crm_case_receipts", "ticket.outbox_events"],
    "crm_service": ['"DeskReceipt"', '"Deal"', '"OutboxMessage"'],
    "finance_service": ['"SalesOrder"', '"Invoice"', '"Payment"', '"InvoiceCredit"', '"ServiceAdvance"', '"OutboxMessage"'],
    "sla_engine": ["sla.sla_instances", "sla.outbox_events"],
}


def sql(container, db, query):
    # SQL on the acceptance host is restricted to reads. All writes run on tmpfs copies.
    args = ["docker", "exec", "-i", container, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
            "-U", "postgres", "-d", db]
    return run(*args, data=query.encode())


def fingerprint(container, db, tables):
    # Only row hashes and counts cross the database boundary, not record bodies.
    queries = [
        f"SELECT count(*), md5(string_agg(d, ',' ORDER BY d)) FROM "
        f"(SELECT md5(to_jsonb(x)::text) AS d FROM {table} x) s;" for table in tables
    ]
    return sql(container, db, "BEGIN READ ONLY; SET LOCAL TIME ZONE 'UTC';\n" + "\n".join(queries) + "\nCOMMIT;")


def spawn(name, options, env, args):
    # Offline containers, no host port, no service credentials shared with the source.
    image = run("docker", "inspect", service(name), "--format", "{{.Image}}")
    cmd = ["docker", "run", "--rm", "-d", "--network", "none", "--cpus", "1",
           "--memory", "768m", "--memory-swap", "768m", "--label", "pilot=restore27", *options]
    for key in env:
        cmd.extend(["-e", key])
    return sp.check_output([*cmd, image, *args], env={**os.environ, **env}, timeout=15).decode().strip()


def wait_ready(container, *cmd):
    for _ in range(30):
        if sp.run(["docker", "exec", container, *cmd], stdout=sp.DEVNULL,
                  stderr=sp.DEVNULL, timeout=6).returncode == 0:
            return
        time.sleep(1)
    raise RuntimeError("isolated clone did not start")


def broker():
    """Replay identifiers only. This synthetic sink checks delivery, not a production subscriber."""
    source = service("pg")
    lines = sql(source, "ticket_engine", """
        SELECT json_build_array(tenant_id,id,aggregate_id,event_type)
          FROM ticket.outbox_events
         WHERE status='PUBLISHED' AND tenant_id IN ('desk26','qaqueue26')
         ORDER BY created_at,id;
    """).splitlines()
    require(0 < len(lines) <= 2000, "unexpected source cohort")
    expected = {(row[0], row[1]): row for row in map(json.loads, lines)}
    tenants = {"desk26", "qaqueue26"}
    require(len(expected) == len(lines) and {t for t, _ in expected} == tenants,
            "source needs two tenants and distinct event ids")
    # The offline broker runs on tmpfs. Terminate only the child this shell started.
    init = """
        set -eu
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
    """
    lab = spawn("kafka", ["--tmpfs", "/tmp:rw,size=200m,mode=1777"],
                {"KAFKA_HEAP_OPTS": "-Xms128m -Xmx192m"}, ["sh", "-ec", init])
    cli = ["docker", "exec", "-i", "-e", "KAFKA_HEAP_OPTS=-Xms48m -Xmx96m", lab]
    target = ["--bootstrap-server", "localhost:9092", "--topic", "qa28"]
    ready = ["sh", "-ec", "test -f /tmp/kraft-combined-logs/meta.properties && "
             "bash -c 'exec 3<>/dev/tcp/127.0.0.1/9092'"]

    def publish(batch):
        capacity()
        run(*cli, "kafka-console-producer", *target, "--producer-property", "acks=all",
            "--producer-property", "delivery.timeout.ms=12000", "--producer-property", "request.timeout.ms=5000",
            data=("\n".join(batch) + "\n").encode())

    def drain(batch):
        capacity()
        # New replay reader from offset zero. Stop at the fixed watermark, never change live offsets.
        records = run(*cli, "kafka-console-consumer", *target, "--partition", "0", "--offset", "earliest",
                      "--max-messages", str(len(batch)), "--timeout-ms", "12000").splitlines()
        require(records == batch, "log order, count or contents mismatch")
        return records

    try:
        require(run("docker", "inspect", lab, "--format", "{{.HostConfig.NetworkMode}}") == "none",
                "broker must be offline")
        wait_ready(lab, *ready)
        run(*cli, "kafka-topics", "--create", *target, "--partitions", "1", "--replication-factor", "1")
        publish(lines)
        run(*cli, "touch", "/tmp/interrupt")
        wait_ready(lab, "test", "-e", "/tmp/down")
        require(sp.run(["docker", "exec", lab, *ready], timeout=5, stderr=sp.DEVNULL).returncode != 0,
                "broker outage not confirmed")
        start = time.monotonic()
        run(*cli, "touch", "/tmp/restart")
        wait_ready(lab, *ready)
        drain(lines)
        print("PASS acknowledged messages after abrupt broker restart", len(lines),
              "recovered and read in seconds", round(time.monotonic()-start, 1))
        retry = list(reversed(lines)) + ['{"unsupported":true}'] + lines[:1]
        publish(retry)
        ledger = {}
        quarantine = []
        for event in drain(lines + retry):
            row = json.loads(event)
            if not isinstance(row, list) or len(row) != 4:
                quarantine.append(event)
                continue
            key = (row[0], row[1])
            require(ledger.setdefault(key, row) == row, "conflicting duplicate")
        require(ledger == expected and quarantine == ['{"unsupported":true}'], "replay did not converge")
        print("PASS synthetic sink", len(lines + retry), "deliveries, 1 quarantined, unique by tenant",
              {t: sum(1 for tenant, _ in ledger if tenant == t) for t in sorted(tenants)})
    finally:
        sp.run(["docker", "stop", "-t", "3", lab], check=True, timeout=15, stdout=sp.DEVNULL)



def attachment_restore(pg, target):
    import re
    # Only explicitly scoped, scanned synthetic files may enter the encrypted-session-free lab archive.
    keys = sql(pg, "ticket_engine", """
        SELECT a.s3_key,a.size_bytes FROM ticket.ticket_attachments a
        JOIN ticket.ticket_threads t ON a.thread_id=t.id AND a.tenant_id=t.tenant_id
        WHERE a.tenant_id='desk26' AND a.s3_bucket='nexusdesk-attachments'
          AND a.scan_status='CLEAN' AND NOT t.is_internal AND NOT t.is_system
          AND a.filename IN ('installation.txt','install.png') ORDER BY a.s3_key;
    """).splitlines()
    require(len(keys) == 2, "expected two synthetic attachments")
    source = service("minio")
    alias = 'export MC_HOST_lab="http://${MINIO_ROOT_USER}:${MINIO_ROOT_PASSWORD}@127.0.0.1:9000"; '
    wait_ready(target, "sh", "-ec", alias + "mc ls lab")
    run("docker", "exec", target, "sh", "-ec", alias + "mc mb lab/nexusdesk-attachments")
    for record in keys:
        key, size = record.split("|")
        require(re.fullmatch(r"tenants/desk26/attachments/\w+/\w+/(installation\.txt|install\.png)", key)
                and 0 < int(size) < 2097153, "invalid object metadata")
        obj = "lab/nexusdesk-attachments/" + key
        def read(store):
            return sp.check_output(["docker", "exec", store, "sh", "-ec", alias + 'mc cat "$1"', "sh", obj],
                                   stderr=sp.DEVNULL, timeout=10)
        raw = read(source)
        require(len(raw) == int(size), "source object size mismatch")
        sp.run(["docker", "exec", "-i", target, "sh", "-ec", alias + 'mc pipe "$1"', "sh", obj],
               input=raw, check=True, timeout=10, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
        require(hashlib.sha256(read(target)).digest() == hashlib.sha256(raw).digest(),
                "restored attachment mismatch")
    print("PASS two scanned object hashes on an independent offline object store")


def reconcile(pg):
    intents = sql(pg, "crm_service", """
        SELECT "pairId", epoch, "accountId", "intentId", kind, "remoteId", status
        FROM "DeskReceipt" WHERE "tenantId"='crm26' AND kind IN ('CREATE','REPLY');
    """).splitlines()
    receipts = set(sql(pg, "ticket_engine", """
        SELECT r.pair_id,r.epoch,r.account_id,r.intent_id,r.ticket_id
        FROM ticket.crm_case_receipts r JOIN ticket.tickets t
        ON r.tenant_id=t.tenant_id AND r.ticket_id=t.id WHERE r.tenant_id='desk26';
    """).splitlines())
    replies = dict(row.split("|") for row in sql(pg, "ticket_engine", """
        SELECT id,ticket_id FROM ticket.ticket_threads WHERE tenant_id='desk26'
          AND NOT is_internal AND NOT is_system AND author_type='AGENT';
    """).splitlines())
    counts = {"CREATE": 0, "REPLY": 0}
    seen = set()
    for line in intents:
        pair, epoch, account, intent, kind, remote, state = line.split("|")
        require(state == "CONFIRMED" and remote and remote not in seen, "unsettled or duplicate receipt")
        seen.add(remote)
        if kind == "REPLY":
            intent = "reply:" + intent
            remote = replies[remote]
        key = "|".join([pair, epoch, account, intent, remote])
        require(key in receipts, "restore mismatch for confirmed receipt")
        receipts.remove(key)
        counts[kind] += 1
    require(all(counts.values()), "empty case or reply evidence")
    require(len(receipts) == 1 and next(iter(receipts)).endswith("|cmy7dgia9000rxbllg6rxtil5"),
            "unmatched Desk receipt outside the explicit signed test fixture")
    print("PASS confirmed receipts", counts, "plus one direct signed probe")
    totals = sql(pg, "finance_service", """
        WITH ledger AS (
          SELECT currency,total AS charge,0 AS paid,0 AS credit FROM "Invoice"
            WHERE "tenantId"='crm26' AND status='PAID'
          UNION ALL SELECT currency,0,amount,0 FROM "Payment"
            WHERE "tenantId"='crm26' AND status='COMPLETED'
          UNION ALL SELECT currency,0,0,amount FROM "InvoiceCredit" WHERE "tenantId"='crm26'
        ) SELECT currency,sum(charge),sum(paid),sum(credit),sum(charge-paid-credit)=0
          FROM ledger GROUP BY currency ORDER BY currency;
    """).splitlines()
    require(len(totals) == 2 and all(t.endswith("|t") for t in totals), "financial imbalance")
    bad = sql(pg, "finance_service", """
        SELECT count(*) FROM "Invoice" i WHERE i."tenantId"='crm26' AND i.status='PAID'
          AND i.total <> COALESCE((SELECT sum(amount) FROM "Payment" p
              WHERE p."tenantId"=i."tenantId" AND p."invoiceId"=i.id AND p.currency=i.currency
                AND p.status='COMPLETED'),0)
            + COALESCE((SELECT sum(amount) FROM "InvoiceCredit" c
              WHERE c."tenantId"=i."tenantId" AND c."invoiceId"=i.id AND c.currency=i.currency),0);
        SELECT count(*) FROM "ServiceAdvance" a LEFT JOIN "Payment" p
          ON a."tenantId"=p."tenantId" AND a."invoiceId"=p."invoiceId" AND a."paymentId"=p.id
          WHERE a."tenantId"='crm26' AND (
            (a.status='APPLIED' AND (p.id IS NULL OR p.currency<>a.currency OR p.amount<>a.amount
              OR p.status<>'COMPLETED' OR a."verifiedBy"=a."recordedBy"))
            OR (a.status<>'APPLIED' AND a."paymentId" IS NOT NULL));
        SELECT count(*) FROM "ServiceAdvance" a
          LEFT JOIN "SalesOrder" o ON o.id=a."orderId" AND o."tenantId"=a."tenantId"
          LEFT JOIN "Invoice" i ON i.id=a."invoiceId" AND i."tenantId"=a."tenantId"
          WHERE a."tenantId"='crm26' AND (
            (a."orderId" IS NULL AND a."invoiceId" IS NULL)
            OR (a."orderId" IS NOT NULL AND (o.id IS NULL OR o.currency<>a.currency
                OR (a."invoiceId" IS NOT NULL AND i."orderId" IS DISTINCT FROM o.id)))
            OR (a."invoiceId" IS NOT NULL AND (i.id IS NULL OR i.currency<>a.currency))
            OR (a.status IN ('REFUND_PENDING','REFUNDED') AND (a."refundRecordedBy" IS NULL
                OR a."refundReference" IS NULL OR a."refundAt" IS NULL OR a."refundAt"<a."receivedAt"))
            OR (a.status='REFUNDED' AND (a."refundVerifiedBy" IS NULL OR a."refundVerifiedAt" IS NULL
                OR a."refundVerifiedBy"=a."refundRecordedBy" OR a."refundVerification" IS NULL)));
        SELECT count(*) - count(distinct "paymentId") FROM "ServiceAdvance"
          WHERE "tenantId"='crm26' AND status='APPLIED';
    """)
    require(bad.splitlines() == ["0", "0", "0", "0"], "invoice, applied deposit or unique receipt mismatch")
    print("PASS per-invoice and advance controls, charge, payment, credit", totals)
    bad = sql(pg, "ticket_service", """
        SELECT count(*) FROM "ServiceLaborReview" r
          LEFT JOIN "TicketServiceEntry" e ON e.id=r."entryId" AND e."tenantId"=r."tenantId" AND e."ticketId"=r."ticketId"
          LEFT JOIN "ServiceWorkAuthorization" a ON e."workAuthorizationId"=a.id AND e."tenantId"=a."tenantId"
            AND e."ticketId"=a."ticketId"
          WHERE e.id IS NULL OR e.category<>'LABOR' OR e."reversalOfId" IS NOT NULL
            OR e."actorId"=r."reviewerId" OR a."verifiedById"=r."reviewerId" OR e.currency<>r.currency
            OR (e."workAuthorizationId" IS NOT NULL AND (a.id IS NULL OR a.amount<>e.amount
                OR a.currency<>e.currency OR a.category<>e.category OR a."sourceLine"<>e."sourceLine"))
            OR e.amount<>round(r."hourlyRate"*r.minutes/60,r."minorDigits")
            OR r."overheadAmount"<>round(e.amount*r."overheadBps"/10000,r."minorDigits");
    """)
    require(bad == "0", "invalid labor reconciliation")
    print("PASS labor source, review and overhead reconciliation")


def replay_gap(pg):
    """Withhold one received intent in the restore only, then replay its exact receipt twice."""
    require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none",
            "reconciliation rehearsal requires an offline clone")
    withheld_receipt(pg, sql)


def withheld_receipt(pg, sql):
    """Withhold only through the disposable target's SQL adapter."""
    table = "ticket.crm_case_receipts"
    before = fingerprint(pg, "ticket_engine", [table])
    sql(pg, "ticket_engine", """
        BEGIN;
        CREATE TABLE qa_receipt_backup AS
          SELECT * FROM ticket.crm_case_receipts WHERE tenant_id='desk26'
            AND intent_id LIKE 'reply:%' ORDER BY intent_id LIMIT 1;
        DELETE FROM ticket.crm_case_receipts r USING qa_receipt_backup b
          WHERE r.tenant_id=b.tenant_id AND r.intent_id=b.intent_id;
        COMMIT;
    """)
    try:
        reconcile(pg)
    except RuntimeError as error:
        require(str(error) == "restore mismatch for confirmed receipt", "unexpected rejection")
    else:
        raise RuntimeError("readiness gate accepted an incomplete restore")
    replay = "INSERT INTO ticket.crm_case_receipts SELECT * FROM qa_receipt_backup ON CONFLICT DO NOTHING;"
    sql(pg, "ticket_engine", "BEGIN;" + replay * 2 + "DROP TABLE qa_receipt_backup; COMMIT;")
    require(fingerprint(pg, "ticket_engine", [table]) == before, "duplicate repair changed receipt history")
    print("PASS withheld receipt blocked readiness, duplicate replay restored exact history")


def migration(pg, store):
    """Rehearse a frozen handoff on the unnetworked copy only. Never enable dual writes."""
    require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none",
            "migration fixture requires offline clone")
    crm, desk, sla = "ticket_service", "ticket_engine", "sla_engine"
    effects = {crm: ['"OutboxMessage"'], desk: ["ticket.outbox_events"],
               sla: ["sla.outbox_events"], "finance_service": TABLES["finance_service"]}
    before = {db: fingerprint(pg, db, tables) for db, tables in effects.items()}
    sql(pg, crm, """
        BEGIN;
        INSERT INTO "Ticket" (id,"tenantId",number,subject,description,status,"requesterEmail",
          "requesterContactId","resolutionDueAt","slaPausedAt","updatedAt") VALUES
          ('cold27','crm26','QA27','Replacement','Synthetic','PENDING','buyer1@example.test',
           'salma26','2027-01-04 14:00','2027-01-04 10:00',now());
        INSERT INTO "TicketComment" (id,"tenantId","ticketId","authorId",body,"isInternal") VALUES
          ('public27','crm26','cold27','buyer1','Contact me',false),
          ('private27','crm26','cold27','qa-AGENT','Operator evidence',true);
        INSERT INTO "CsatSurvey" (id,"tenantId","ticketId",token,status,score,comment,"expiresAt","updatedAt")
          VALUES ('csat27','crm26','cold27','inactive27','RESPONDED',4,'prior cycle',now()-interval '1 day',now());
        INSERT INTO "TicketServiceEntry"
          (id,"tenantId","ticketId","actorId","requestId",category,amount,currency,"reversalOfId","sourceLine",reason) VALUES
          ('fee27','crm26','cold27','qa-AGENT','request27','LABOR',12.345,'KWD',NULL,'pilot27',NULL),
          ('adjust27','crm26','cold27','qa-AGENT','request28','LABOR',12.345,'KWD','fee27',NULL,'reversal');
        COMMIT;
    """)
    # Database-enforced single-writer rehearsal. Restrict the disposable cohort
    # before extracting its watermark. Only the restore owner may import while frozen.
    # Probe the app role on both sides before and after each ownership transition.
    def fence(db, enabled):
        tables = ([('"Ticket"', 'id'), ('"TicketComment"', 'ticketId')] if db == crm else
                  [('ticket.tickets', 'id'), ('ticket.ticket_threads', 'ticket_id')])
        cohort = "cold27" if db == crm else "warm27"
        ddl = """
          CREATE OR REPLACE FUNCTION qa_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF current_user <> 'postgres' AND
              (to_jsonb(OLD)->>TG_ARGV[0] = TG_ARGV[1] OR to_jsonb(NEW)->>TG_ARGV[0] = TG_ARGV[1])
            THEN RAISE EXCEPTION 'writer frozen' USING ERRCODE = 'P0027'; END IF;
            IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
            RETURN NEW;
          END; $$;
        """
        for table, field in tables:
            ddl += f"DROP TRIGGER IF EXISTS qa_fence ON {table};"
            if enabled:
                ddl += (f"CREATE TRIGGER qa_fence BEFORE INSERT OR UPDATE OR DELETE ON {table} "
                        f"FOR EACH ROW EXECUTE FUNCTION qa_frozen('{field}', '{cohort}');")
        sql(pg, db, 'BEGIN;' + ddl + 'COMMIT;')

    def writer(db, frozen):
        tenant = "crm26" if db == crm else "desk26"
        edit = ('UPDATE "TicketComment" SET body=body WHERE id=\'public27\' AND "tenantId"=\'crm26\'' if db == crm
                else "UPDATE ticket.ticket_threads SET body=body WHERE id='public27' AND tenant_id='desk26'")
        sql(pg, db, f"""
            BEGIN;
            SET LOCAL ROLE app_user;
            SET LOCAL app.current_tenant = '{tenant}';
            SET LOCAL app.current_tenant_id = '{tenant}';
            DO $$ BEGIN
              {edit};
              IF NOT FOUND OR {str(frozen).lower()} THEN RAISE EXCEPTION 'incorrect writer'; END IF;
            EXCEPTION WHEN SQLSTATE 'P0027' THEN
              IF NOT {str(frozen).lower()} THEN RAISE; END IF;
            END $$;
            ROLLBACK;
        """)

    writer(crm, False)
    fence(crm, True)
    writer(crm, True)
    fence(desk, True)
    service_tables = ['"TicketServiceEntry"', '"ServiceWorkAuthorization"', '"ServiceLaborReview"', '"CsatSurvey"', '"Ticket"']
    ledger = fingerprint(pg, crm, service_tables)
    ticket = sql(pg, crm, """
        SELECT json_build_object('subject',t.subject,'body',t.description,'due',t."resolutionDueAt",
          'paused',t."slaPausedAt",'score',s.score,'comment',s.comment)
        FROM "Ticket" t JOIN "CsatSurvey" s ON t.id=s."ticketId" AND s."tenantId"=t."tenantId"
        WHERE t.id='cold27' AND t."tenantId"='crm26' AND t."requesterContactId"='salma26'
          AND t.status='PENDING' AND t."slaPausedAt" IS NOT NULL;
    """)
    require(bool(ticket), "fixture does not match tenant and mapping")
    # Pass row projections as hex-encoded JSON. No variable source text becomes SQL.
    def record(value):
        return "convert_from(decode('" + value.encode().hex() + "','hex'),'UTF8')::jsonb"

    source = record(ticket)
    def comments(db):
        query = ("""SELECT id, "authorId" AS author, body, "isInternal" AS private, "createdAt" AS stamp
            FROM "TicketComment" WHERE "tenantId"='crm26' AND "ticketId"='cold27'""" if db == crm else
            """SELECT id, author_id AS author, body, is_internal AS private, "createdAt" AS stamp
            FROM ticket.ticket_threads WHERE tenant_id='desk26' AND ticket_id='warm27'""")
        return sql(pg, db, f"SELECT json_agg(x ORDER BY id) FROM ({query}) x;")

    threads = record(comments(crm))
    stage = f"""
        INSERT INTO ticket.tickets(id,tenant_id,ticket_number,subject,description,status,requester_id,
          requester_email,requester_name,due_at,satisfaction_score,satisfaction_comment,"updatedAt")
          SELECT 'warm27','desk26','QA27',r->>'subject',r->>'body','PENDING','buyer1',
            'buyer1@example.test','Buyer',(r->>'due')::timestamp,(r->>'score')::int,r->>'comment',now()
            FROM (SELECT {source} r) s;
        INSERT INTO ticket.ticket_threads
          (id,tenant_id,ticket_id,author_id,author_type,body,is_internal,channel,"createdAt")
          SELECT r->>'id','desk26','warm27',r->>'author',
            (CASE WHEN r->>'author'='buyer1' THEN 'CUSTOMER' ELSE 'AGENT' END)::ticket."AuthorType",
            r->>'body',(r->>'private')::boolean,'web',(r->>'stamp')::timestamp
          FROM jsonb_array_elements({threads}) r;
    """
    # A disconnected client must not leave partial history visible.
    sql(pg, desk, "BEGIN;\n" + stage + "\n\\q\n")
    require(sql(pg, desk, "SELECT count(*) FROM ticket.tickets WHERE id='warm27';") == "0",
            "uncommitted ticket survived disconnect")
    sql(pg, desk, "BEGIN;" + stage + "COMMIT;")
    require(comments(crm) == comments(desk), "comment history diverged")
    sql(pg, sla, f"""
        INSERT INTO sla.sla_policies (id,tenant_id,name,response_time_minutes,resolution_time_minutes,
            escalation_levels,updated_at) VALUES ('policy27','desk26','Test',15,240,'[]',now());
        INSERT INTO sla.sla_instances (id,tenant_id,ticket_id,policy_id,status,paused_at,resolution_deadline,updated_at)
          SELECT 'timer27','desk26','warm27','policy27','PAUSED',(r->>'paused')::timestamp,
            (r->>'due')::timestamp,now() FROM (SELECT {source} r) s;
    """)
    require(sql(pg, sla, """SELECT resolution_deadline-paused_at FROM sla.sla_instances
        WHERE id='timer27' AND tenant_id='desk26' AND status='PAUSED';""") == "04:00:00",
            "remaining resolution clock did not survive")
    require(sql(pg, desk, """SELECT count(*) FROM ticket.tickets WHERE id='warm27'
        AND tenant_id='desk26' AND satisfaction_score=4 AND satisfaction_comment='prior cycle'
        AND due_at='2027-01-04 14:00';""") == "1", "missing survey or deadline")
    writer(desk, True)
    fence(desk, False)
    writer(crm, True)
    writer(desk, False)
    sql(pg, desk, """BEGIN;
        SET LOCAL ROLE app_user;
        SET LOCAL app.current_tenant = 'desk26';
        INSERT INTO ticket.ticket_threads
        (id,tenant_id,ticket_id,author_id,author_type,body,is_internal,channel) VALUES
        ('after27','desk26','warm27','buyer1','CUSTOMER','New answer',false,'web'); COMMIT;""")
    # The CRM ticket store has no attachment column. Preserve private evidence in
    # a separate offline archive. It must never bind to the public buyer response.
    require(run("docker", "inspect", store, "--format", "{{.HostConfig.NetworkMode}}") == "none",
            "archive rehearsal requires offline storage")
    alias = 'export MC_HOST_lab="http://${MINIO_ROOT_USER}:${MINIO_ROOT_PASSWORD}@127.0.0.1:9000"; '
    key = "lab/nexusdesk-attachments/tenants/desk26/attachments/warm27/private27/evidence.txt"
    evidence = b"Private pilot attachment"
    sp.run(["docker", "exec", "-i", store, "sh", "-ec", alias + 'mc pipe "$1"', "sh", key],
           input=evidence, check=True, stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=10)
    sql(pg, desk, f"""
        INSERT INTO ticket.ticket_attachments
          (id,tenant_id,ticket_id,thread_id,filename,mime_type,size_bytes,s3_bucket,s3_key)
          SELECT 'evidence27',tenant_id,ticket_id,id,'evidence.txt','text/plain',{len(evidence)},
            'nexusdesk-attachments','tenants/desk26/attachments/warm27/private27/evidence.txt'
          FROM ticket.ticket_threads WHERE id='private27' AND is_internal AND tenant_id='desk26'
            AND ticket_id='warm27';
    """)
    # Freeze the received cohort. Replay twice into CRM without re-posting the commercial ledger.
    fence(desk, True)
    writer(desk, True)
    writer(crm, True)
    delta = record(comments(desk))
    apply = f"""INSERT INTO "TicketComment" (id,"tenantId","ticketId","authorId",body,"isInternal","createdAt")
          SELECT r->>'id','crm26','cold27',r->>'author',r->>'body',(r->>'private')::boolean,
            (r->>'stamp')::timestamp FROM jsonb_array_elements({delta}) r ON CONFLICT (id) DO NOTHING;"""
    sql(pg, crm, "BEGIN;" + apply + apply + "COMMIT;")
    require(comments(crm) == comments(desk) and len(json.loads(comments(crm))) == 3, "rollback lost reply")
    require(ledger == fingerprint(pg, crm, service_tables),
            "CRM financial or support records changed")
    sidecar = sql(pg, desk, """
        SELECT t.id,a.s3_bucket,a.s3_key,a.size_bytes FROM ticket.ticket_attachments a
          JOIN ticket.ticket_threads t ON a.thread_id=t.id AND a.tenant_id=t.tenant_id AND a.ticket_id=t.ticket_id
        WHERE t.tenant_id='desk26' AND t.ticket_id='warm27' AND t.is_internal AND a.id='evidence27';
    """)
    require(sidecar == "private27|" + key[4:].replace("/", "|", 1) + "|" + str(len(evidence)),
            "private attachment lost its source thread")
    archived = sp.check_output(["docker", "exec", store, "sh", "-ec", alias + 'mc cat "$1"', "sh", key],
                               stderr=sp.DEVNULL, timeout=10)
    require(hashlib.sha256(archived).digest() == hashlib.sha256(evidence).digest(),
            "private file contents changed during rollback")
    require(sql(pg, crm, """SELECT count(*) FROM "TicketComment" WHERE id='private27'
            AND "tenantId"='crm26' AND "ticketId"='cold27' AND "isInternal";""") == "1",
            "archive cannot be safely linked to the restored private thread")
    fence(crm, False)
    writer(crm, False)
    writer(desk, True)
    print("PASS application writer CRM -> frozen -> Desk -> frozen -> CRM with replay")
    print("PASS private evidence retained in offline archive and bound to restored internal comment")
    for db, tables in effects.items():
        require(before[db] == fingerprint(pg, db, tables), "unexpected effects on " + db)
    print("PASS clone-only CRM to Desk to CRM, paused clock, CSAT, private note, reply replay, financial anchors")


def staggered_restore(pg, targets):
    """Cut a Desk snapshot before a known receipt, then restore newer CRM and Finance.

    Stage the exact receipt as a recovery record outside both instances. Use an
    independent postmaster + tmpfs and fresh credentials. All runtime roles
    stay NOLOGIN until the business ledger and every expected fingerprint agree.
    """
    capacity()
    require(run("docker", "inspect", pg, "--format", "{{.HostConfig.NetworkMode}}") == "none",
            "staggered snapshots require an offline source")
    expected = {db: fingerprint(pg, db, tables) for db, tables in TABLES.items()}
    reconcile(pg)
    recovery = spawn("pg", ["--tmpfs", "/var/lib/postgresql/data:rw,size=500m"],
                     {"POSTGRES_PASSWORD": secrets.token_hex(32)}, ["postgres", "-c", "listen_addresses="])
    targets.append(recovery)
    wait_ready(recovery, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
    require(recovery != pg and run("docker", "inspect", recovery, "--format",
            "{{.HostConfig.NetworkMode}}") == "none", "recovery needs a separate isolated instance")
    sql(recovery, "postgres", "CREATE ROLE app_user NOLOGIN; CREATE ROLE nexus_app NOLOGIN; GRANT nexus_app TO app_user; "
        "CREATE ROLE ticket_outbox_relay NOLOGIN; CREATE ROLE pilot26_relay NOLOGIN;")
    journal = sql(pg, "ticket_engine", """
        WITH missing AS (
          DELETE FROM ticket.crm_case_receipts WHERE tenant_id='desk26' AND intent_id=(
            SELECT intent_id FROM ticket.crm_case_receipts WHERE tenant_id='desk26'
            AND intent_id LIKE 'reply:%' ORDER BY intent_id LIMIT 1
          ) RETURNING *
        ) SELECT encode(convert_to(row_to_json(missing)::text,'UTF8'),'hex') FROM missing;
    """)
    require(bool(journal) and bytes.fromhex(journal).hex() == journal, "no unique receipt to repair")
    replay = f"""INSERT INTO ticket.crm_case_receipts
        SELECT * FROM json_populate_record(NULL::ticket.crm_case_receipts,
           convert_from(decode('{journal}', 'hex'),'UTF8')::json)
        ON CONFLICT DO NOTHING;"""
    archives = {}
    captured = {}
    for db in ["ticket_engine", "sla_engine", "ticket_service", "finance_service", "crm_service"]:
        capacity()
        archives[db] = sp.check_output(["docker", "exec", pg, "pg_dump", "-U", "postgres",
                                        "-Fc", db], timeout=45)
        captured[db] = time.monotonic()
        if db == "ticket_engine":
            sql(pg, db, replay)
            require(fingerprint(pg, db, TABLES[db]) == expected[db], "source replay failed")
    print("Desk-to-CRM archive skew seconds", round(captured["crm_service"] - captured["ticket_engine"], 3))
    begin = time.monotonic()
    for db, archive in archives.items():
        run("docker", "exec", recovery, "createdb", "-U", "postgres", db)
        run("docker", "exec", "-i", recovery, "pg_restore", "--exit-on-error", "-U", "postgres",
            "-d", db, data=archive)
    try:
        reconcile(recovery)
    except RuntimeError as exc:
        require(str(exc) == "restore mismatch for confirmed receipt", "unexpected refusal")
    else:
        raise RuntimeError("stale Desk restore admitted writes")
    require(sql(recovery, "postgres", "SELECT count(*) FROM pg_roles WHERE rolcanlogin AND rolname <> 'postgres'") == "0",
            "application login admitted before verification")
    sql(recovery, "ticket_engine", "BEGIN;" + replay * 2 + "COMMIT;")
    reconcile(recovery)
    for db, tables in TABLES.items():
        require(fingerprint(recovery, db, tables) == expected[db], f"replay mismatch in {db}")
    print("PASS stale cut rejected, duplicate journal replay reconciled", sum(map(len, TABLES.values())),
          "tables in seconds", round(time.monotonic() - begin, 3))
    return recovery


def restore(staggered=False):
    source = service("pg")
    started = time.monotonic()
    targets = []
    try:
        pg = spawn("pg", ["--tmpfs", "/var/lib/postgresql/data:rw,size=400m"],
                   {"POSTGRES_PASSWORD": secrets.token_hex(32)}, ["postgres", "-c", "listen_addresses="])
        targets.append(pg)
        wait_ready(pg, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
        sql(pg, "postgres", "CREATE ROLE app_user; CREATE ROLE nexus_app; GRANT nexus_app TO app_user; "
            "CREATE ROLE ticket_outbox_relay; CREATE ROLE pilot26_relay;")
        for db, tables in TABLES.items():
            capacity()
            original = fingerprint(source, db, tables)
            archive = sp.check_output(["docker", "exec", source, "pg_dump", "-U", "postgres",
                                       "-Fc", db], timeout=45)
            run("docker", "exec", pg, "createdb", "-U", "postgres", db)
            run("docker", "exec", "-i", pg, "pg_restore", "--exit-on-error", "-U", "postgres",
                "-d", db, data=archive)
            require(fingerprint(pg, db, tables) == original, "table fingerprint mismatch " + db)
            print("PASS", db, len(tables), "table fingerprints")
        if staggered:
            pg = staggered_restore(pg, targets)
        else:
            replay_gap(pg)
        reconcile(pg)
        store = spawn("minio", ["--tmpfs", "/data:rw,size=96m,mode=1777"],
                      {"MINIO_ROOT_USER": secrets.token_hex(8), "MINIO_ROOT_PASSWORD": secrets.token_hex(24)},
                      ["server", "/data"])
        targets.append(store)
        attachment_restore(pg, store)
        print("isolated restore verification seconds", round(time.monotonic()-started, 1))
        migration(pg, store)
    finally:
        for container in reversed(targets):
            sp.run(["docker", "stop", "-t", "3", container], check=True, timeout=15, stdout=sp.DEVNULL)


if __name__ == "__main__":
    require(os.getenv("NEXUS_ACCEPTANCE") == "pilot26" and Path.cwd() == Path("/srv/nexus-accept-450-9"),
            "requires isolated pilot directory and marker")
    os.umask(0o077)
    capacity()
    for name in ("pg", "auth", "auth-service", "crm-service", "ticket-engine"):
        service(name)
    if sys.argv[1:] == ["load"]:
        load()
    elif sys.argv[1:] == ["ramp"]:
        load(ramp=True)
    elif sys.argv[1:] == ["broker"]:
        broker()
    elif sys.argv[1:] == ["restore"]:
        restore()
    elif sys.argv[1:] == ["staggered"]:
        restore(staggered=True)
    else:
        raise SystemExit("specify load, ramp, broker, restore or staggered")
