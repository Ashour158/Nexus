"""Restore only the synthetic acceptance ledger and two scanned files on a Windows workstation.

Set NEXUS_ACCEPTANCE=pilot26 and PILOT_SSH_CONFIG to a pinned SSH config with alias
nexus-pilot. Place matching desk-operations.py under app/gate32 in the private pilot.
Trust only the designated disposable pilot. Its schema is executed on the workstation.
No login data is copied. This does not restore services or prove independent key custody.
"""

import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess as sp
import tempfile
import time
import zipfile

spec = importlib.util.spec_from_file_location(
    "ops", Path(__file__).with_name("desk-operations.py")
)
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)

CAPTURE = r'''
import hashlib, importlib.util, io, json, re, subprocess as sp, sys, zipfile
spec=importlib.util.spec_from_file_location("ops","app/gate32/desk-operations.py")
ops=importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)
pg = ops.service("pg")
ops.capacity()
out = io.BytesIO()
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    manifest = {}
    for db in ["ticket_engine","sla_engine","ticket_service","finance_service","crm_service"]:
        tables = ops.TABLES[db]
        before = ops.fingerprint(pg, db, tables)
        cmd = ["docker","exec",pg,"pg_dump","-U","postgres","-d",db,"-O","-x","--no-publications",
               "--no-subscriptions","--no-security-labels","--no-comments"]
        z.writestr(db+".schema", sp.check_output(cmd+["--schema-only","--section=pre-data"],timeout=45))
        z.writestr(db+".rows", sp.check_output(cmd+["--data-only","--no-blobs"]+
                   ["--table="+t for t in tables],timeout=45))
        ops.require(ops.fingerprint(pg,db,tables)==before, "input changed during capture")
        manifest[db] = before
    z.writestr("manifest",json.dumps(manifest))
    store=ops.service("minio")
    keys=ops.sql(pg,"ticket_engine","""SELECT a.s3_key,a.size_bytes FROM ticket.ticket_attachments a
        JOIN ticket.ticket_threads t ON a.thread_id=t.id AND a.tenant_id=t.tenant_id
        WHERE a.tenant_id='desk26' AND a.s3_bucket='nexusdesk-attachments'
          AND a.scan_status='CLEAN' AND NOT t.is_internal AND NOT t.is_system
          AND a.filename IN ('installation.txt','install.png') ORDER BY a.s3_key""").splitlines()
    ops.require(len(keys)==2,"object count")
    for idx,row in enumerate(keys):
        key,size=row.split("|")
        ops.require(re.fullmatch(r"tenants/desk26/attachments/\w+/\w+/(installation\.txt|install\.png)",key)
                    and 0<int(size)<=2097152,"object outside pilot")
        raw=sp.check_output(["docker","exec",store,"sh","-ec",
            'export MC_HOST_lab="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@127.0.0.1:9000"; mc cat "$1"',
            "sh","lab/nexusdesk-attachments/"+key],stderr=sp.DEVNULL,timeout=10)
        ops.require(len(raw)==int(size),"object size")
        z.writestr(str(idx),raw)
        z.writestr(str(idx)+".sha",hashlib.sha256(raw).hexdigest())
sys.stdout.buffer.write(out.getvalue())
'''


def restore():
    ops.require(
        os.getenv("NEXUS_ACCEPTANCE") == "pilot26" and os.name == "nt",
        "pilot workstation only",
    )
    started = time.monotonic()
    data = sp.check_output(
        [
            "ssh",
            "-T",
            "-F",
            os.environ["PILOT_SSH_CONFIG"],
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "nexus-pilot",
            "cd /srv/nexus-accept-450-9 && python3 -",
        ],
        input=CAPTURE.encode(),
        timeout=150,
    )
    archive = zipfile.ZipFile(io.BytesIO(data))
    manifest = json.loads(archive.read("manifest"))
    ops.require(set(manifest) == set(ops.TABLES), "missing database")
    binaries = Path(os.environ["ProgramFiles"]) / "PostgreSQL/17/bin"
    with tempfile.TemporaryDirectory(prefix="pilot-restore-") as scratch:
        root = Path(scratch)
        cluster = root / "pg"
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = str(sock.getsockname()[1])
        password = secrets.token_hex(32)
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PG")}
        env.update(
            PGHOST="127.0.0.1", PGPORT=port, PGUSER="postgres", PGCLIENTENCODING="UTF8"
        )

        def command(tool, *args, data=None):
            if tool == "pg_ctl":
                sp.run(
                    [binaries / "pg_ctl.exe", *args],
                    cwd=root,
                    env=env,
                    stdin=sp.DEVNULL,
                    stdout=sp.DEVNULL,
                    stderr=sp.DEVNULL,
                    check=True,
                    timeout=75,
                )
                return b""
            result = sp.run(
                [binaries / (tool + ".exe"), *args],
                cwd=root,
                env=env,
                input=data,
                capture_output=True,
                timeout=75,
            )
            if result.returncode:
                raise RuntimeError(f"{tool} exited with status {result.returncode}")
            return result.stdout

        pw = root / "bootstrap"
        pw.write_text(password + "\n", encoding="ascii")
        command(
            "initdb",
            "-D",
            cluster,
            "--auth=scram-sha-256",
            "--pwfile=" + str(pw),
            "-U",
            "postgres",
            "--locale=C",
            "--encoding=UTF8",
        )
        pw.unlink()
        command(
            "pg_ctl",
            "-D",
            cluster,
            "-l",
            root / "server.log",
            "-w",
            "start",
            "-o",
            f"-h 127.0.0.1 -p {port} -c shared_buffers=16MB -c max_connections=10",
        )
        env["PGPASSWORD"] = password

        def sql(target, db, query):
            ops.require(
                target == "local" and db in {*manifest, "postgres"}, "wrong target"
            )
            return (
                command(
                    "psql",
                    "-XqAt",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-d",
                    db,
                    data=query.encode(),
                )
                .decode()
                .replace("\r\n", "\n")
                .strip()
            )

        original_sql = ops.sql
        ops.sql = sql
        try:
            for db, expected in manifest.items():
                sql("local", "postgres", "CREATE DATABASE " + db)
                command(
                    "psql",
                    "-Xq",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-d",
                    db,
                    data=archive.read(db + ".schema")
                    + b"\n"
                    + archive.read(db + ".rows"),
                )
                ops.require(
                    ops.fingerprint("local", db, ops.TABLES[db]) == expected,
                    "mismatch " + db,
                )
            ops.require(
                sql(
                    "local",
                    "postgres",
                    "SELECT count(*) FROM pg_roles WHERE rolcanlogin AND rolname <> 'postgres'",
                )
                == "0",
                "unexpected login",
            )
            sql(
                "local",
                "ticket_engine",
                "ALTER TABLE ticket.crm_case_receipts ADD PRIMARY KEY (tenant_id,pair_id,intent_id)",
            )
            ops.withheld_receipt("local", sql)
            ops.reconcile("local")
            for idx in ("0", "1"):
                obj = root / idx
                obj.write_bytes(archive.read(idx))
                ops.require(
                    hashlib.sha256(obj.read_bytes()).hexdigest()
                    == archive.read(idx + ".sha").decode(),
                    "object mismatch",
                )
            print(
                f"PASS alternate machine {sum(map(len, ops.TABLES.values()))} tables and two scanned files, seconds",
                round(time.monotonic() - started, 2),
            )
        finally:
            ops.sql = original_sql
            command("pg_ctl", "-D", cluster, "stop", "-m", "fast", "-w")


if __name__ == "__main__":
    restore()
