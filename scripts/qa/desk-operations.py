"""Private pilot checks. Run from the disposable pilot directory, never against production.

NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py load
NEXUS_ACCEPTANCE=pilot26 python3 desk-operations.py restore

Read-only on source data except ordinary authentication events. Never print tokens or rows.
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


def load():
    # Eight independent sign-ins, at most eight outstanding calls and 24 reads/s.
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
    with futures.ThreadPoolExecutor(max_workers=9) as pool:
        metrics = pool.submit(resources, ["crm-service", "ticket-engine", "pg", "kafka"])
        for _ in range(30):
            capacity()
            before = time.monotonic()
            for role, status, valid, elapsed in pool.map(sample, paths):
                measurements[role].append(elapsed)
                if not valid:
                    failures.append((role, status))
            if failures:
                break
            time.sleep(max(0, 1/3 - (time.monotonic() - before)))
        print("during load", metrics.result())
    print("elapsed seconds", round(time.monotonic() - start, 1), "unexpected", failures)
    for role, values in measurements.items():
        print(role, len(values), "p50 p95 p99 ms",
              *(sorted(values)[math.ceil(len(values)*p)-1] for p in (.5, .95, .99)))
    require(not failures, "unexpected result")


TABLES = {
    "ticket_service": ['"Ticket"', '"TicketComment"', '"TicketServiceEntry"', '"CsatSurvey"', '"OutboxMessage"'],
    "ticket_engine": ["ticket.tickets", "ticket.ticket_threads", "ticket.ticket_attachments",
                      "ticket.crm_case_receipts", "ticket.outbox_events"],
    "crm_service": ['"DeskReceipt"', '"Deal"', '"OutboxMessage"'],
    "finance_service": ['"Invoice"', '"Payment"', '"InvoiceCredit"', '"OutboxMessage"'],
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
    print("PASS charge, payment, credit", totals)


def migration(pg):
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
    ledger = fingerprint(pg, crm, ['"TicketServiceEntry"', '"CsatSurvey"', '"Ticket"'])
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
    sql(pg, desk, """INSERT INTO ticket.ticket_threads
        (id,tenant_id,ticket_id,author_id,author_type,body,is_internal,channel) VALUES
        ('after27','desk26','warm27','buyer1','CUSTOMER','New answer',false,'web');""")
    # Freeze the received cohort. Replay twice into CRM without re-posting the commercial ledger.
    delta = record(comments(desk))
    apply = f"""INSERT INTO "TicketComment" (id,"tenantId","ticketId","authorId",body,"isInternal","createdAt")
          SELECT r->>'id','crm26','cold27',r->>'author',r->>'body',(r->>'private')::boolean,
            (r->>'stamp')::timestamp FROM jsonb_array_elements({delta}) r ON CONFLICT (id) DO NOTHING;"""
    sql(pg, crm, "BEGIN;" + apply + apply + "COMMIT;")
    require(comments(crm) == comments(desk) and len(json.loads(comments(crm))) == 3, "rollback lost reply")
    require(ledger == fingerprint(pg, crm, ['"TicketServiceEntry"', '"CsatSurvey"', '"Ticket"']),
            "CRM financial or support records changed")
    for db, tables in effects.items():
        require(before[db] == fingerprint(pg, db, tables), "unexpected effects on " + db)
    print("PASS clone-only CRM to Desk to CRM, paused clock, CSAT, private note, reply replay, financial anchors")


def restore():
    source = service("pg")
    started = time.monotonic()
    targets = []
    try:
        pg = spawn("pg", ["--tmpfs", "/var/lib/postgresql/data:rw,size=400m"],
                   {"POSTGRES_PASSWORD": secrets.token_hex(32)}, ["postgres", "-c", "listen_addresses="])
        targets.append(pg)
        wait_ready(pg, "sh", "-ec", 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres')
        sql(pg, "postgres", "CREATE ROLE app_user; CREATE ROLE nexus_app; "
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
        reconcile(pg)
        store = spawn("minio", ["--tmpfs", "/data:rw,size=96m,mode=1777"],
                      {"MINIO_ROOT_USER": secrets.token_hex(8), "MINIO_ROOT_PASSWORD": secrets.token_hex(24)},
                      ["server", "/data"])
        targets.append(store)
        attachment_restore(pg, store)
        print("isolated restore verification seconds", round(time.monotonic()-started, 1))
        migration(pg)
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
    elif sys.argv[1:] == ["restore"]:
        restore()
    else:
        raise SystemExit("specify load or restore")
