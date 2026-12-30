# Scenario 18. Run beside desk-operations.py in an isolated pilot.
# Synthetic posted costs only. No customer delivery, invoices or payroll integration.
from collections import Counter
from decimal import Decimal
import importlib.util
import json
import os
from pathlib import Path
import urllib.error
import urllib.request
import uuid

spec = importlib.util.spec_from_file_location("ops", Path(__file__).with_name("desk-operations.py"))
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)
require = ops.require


def source_case():
    token = ops.auth(57401, "manager")
    status, result = ops.request(57400, "/api/v1/tickets?limit=100", token)
    require(status == 200 and not result["hasMore"], "need bounded pilot cohort")
    tickets = result["data"]
    reporting = ops.run("docker", "ps", "-q", "--filter", "label=com.docker.compose.project=nxaccept450",
                        "--filter", "label=com.docker.compose.service=reporting")
    address = ops.run("docker", "inspect", reporting, "--format",
                      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), ops.LocalOnly)
    req = urllib.request.Request(f"http://{address}:3019/v1/reports/reconciliation", headers={
        "Authorization": "Bearer " + token, "x-tenant-id": "desk26"})
    with opener.open(req, timeout=10) as response:
        report = json.load(response)
    require(report["stream"] == "caught_up", "broker checkpoint missing")
    for role, expected in (("read_only_auditor", 200), ("agent", 403)):
        scoped = urllib.request.Request(req.full_url, headers={
            "Authorization": "Bearer " + ops.auth(57401, role), "x-tenant-id": "desk26"})
        try:
            with opener.open(scoped, timeout=10) as response:
                require(response.status == expected and json.load(response)["rows"] == report["rows"],
                        "role report mismatch")
        except urllib.error.HTTPError as error:
            require(error.code == expected, "role did not authorize as expected")
    actual = Counter(t["source"] for t in tickets)
    require(dict(actual) == {r["source"]: r["active"] for r in report["rows"]}, "source counts")
    for row in report["rows"]:
        cohort = [t for t in tickets if t["source"] == row["source"]]
        for key in ("reopened", "resolved", "closed"):
            require(row[key] == sum(t["status"] == key.upper() for t in cohort), key)
        require(row["active"] == sum(row[k] for k in ("opened", "reopened", "resolved", "closed", "unknown")),
                "unclassified ticket")
    print("Reporting and ticket sources agree", dict(actual), report["stream"])
    return "desk26/" + next(t["ticketNumber"] for t in tickets if t["status"] == "RESOLVED")


def exercise():
    require(os.environ.get("NEXUS_ACCEPTANCE") == "pilot26", "wrong environment")
    ops.service("ticket-service")
    reference = source_case()
    admin = ops.auth(57300, "admin")
    viewer = ops.auth(57300, "customer_success")
    seed = uuid.uuid4().hex.upper()
    status, receipt = ops.request(57329, "/api/v1/tickets", admin,
                                  {"subject": "Isolated ledger reconciliation " + seed})
    require(status == 201, "service ticket")
    path = "/api/v1/tickets/" + receipt["data"]["id"] + "/service-ledger"
    require(ops.request(57329, path, viewer)[0] == 403, "restricted financial read")

    def post(data, code=201, suffix=""):
        status, body = ops.request(57329, path + suffix, admin, data)
        require(status == code, f"ledger post {status}, expected {code}")
        return body.get("data", {})

    def entry(category, currency, amount, line, desk=True):
        body = dict(category=category, currency=currency, amount=str(amount),
                    sourceLine=("DESK:" if desk else "") + seed + "/" + line)
        if desk:
            grant = post(dict(body, serviceCaseRef=reference, verified=True), suffix="/authorizations")
            body["workAuthorizationId"] = grant["id"]
        body["requestId"] = str(uuid.uuid4())
        result = post(body)
        require(post(body, 200)["id"] == result["id"], "replay")
        post(dict(body, requestId=str(uuid.uuid4())), 409)
        return result["id"]

    # Completed shifts at internal cost. The vendor line is deliberately reversed.
    kwd = entry("LABOR", "KWD", Decimal("8.230") * 90 / 60, "SHIFT-1")
    entry("PARTS", "KWD", "4.321", "STOCK-1")
    entry("REVENUE", "KWD", "25.000", "RECOGNITION-1")
    wrong = entry("VENDOR", "KWD", "9.500", "REVERSED")
    post(dict(requestId=str(uuid.uuid4()), reversalOfId=wrong, reason="Void duplicate vendor cost"))
    usd = entry("LABOR", "USD", Decimal("24.00") * 45 / 60, "SHIFT-2", False)
    entry("REVENUE", "USD", "30.00", "RECOGNITION-2", False)
    usd_desk = entry("LABOR", "USD", "2.00", "SHIFT-3")
    status, result = ops.request(57329, path, admin)
    require(status == 200, "statement")
    ledger = result["data"]
    require(len(ledger["entries"]) == 8 and not ledger["hasMore"], "posting count")
    require(all(row["workAuthorization"]["serviceCaseRef"] == reference
                for row in ledger["entries"] if row["workAuthorization"]), "wrong case")
    require(sum(bool(row["workAuthorization"]) for row in ledger["entries"]) == 5, "missing case receipt")
    by_source = [(r["source"], r["currency"], r["labor"], r["costs"], r["revenue"],
                  r["contribution"], r["marginPercent"]) for r in ledger["bySource"]]
    require(by_source == [
        ("CRM", "USD", "18.00", "18.00", "30.00", "12.00", "40.00"),
        ("DESK", "KWD", "12.345", "16.666", "25.000", "8.334", "33.34"),
        ("DESK", "USD", "2.00", "2.00", "0.00", None, None),
    ], "source contribution")
    require([(r["currency"], r["costs"], r["contribution"]) for r in ledger["totals"]] ==
            [("KWD", "16.666", "8.334"), ("USD", "20.00", "10.00")], "ledger mismatch")
    print("Verified direct contribution", by_source)
    reviewer = ops.auth(57300, "super_admin")
    endpoint = path + "/labor-reviews"
    for entry_id, currency, minutes, rate, code in [
        (kwd, "KWD", 90, "8.230", "01"),
        (usd, "USD", 45, "24.00", "02"),
        (usd_desk, "USD", 15, "8.00", "03"),
    ]:
        proof = dict(entryId=entry_id, currency=currency, minutes=minutes, hourlyRate=rate,
                     shiftLine=seed + "/TIMESHEET/" + code, workDate="2026-01-01", verified=True,
                     rateReference="PILOT-RATES/" + code, overheadPolicy="PILOT-OH/V1", overheadBps=1500)
        require(ops.request(57329, endpoint, admin, proof)[0] == 403, "self review")
        require(ops.request(57329, endpoint, viewer, proof)[0] == 403, "unauthorized review")
        require(ops.request(57329, endpoint, reviewer, dict(proof, minutes=minutes + 1))[0] == 422,
                "unreconciled shift")
        status, approved = ops.request(57329, endpoint, reviewer, proof)
        require(status == 201, f"labor review {status}")
        status, duplicate = ops.request(57329, endpoint, reviewer, proof)
        require(status == 200 and duplicate["data"]["id"] == approved["data"]["id"], "duplicate review")
        require(ops.request(57329, endpoint, reviewer, dict(proof, overheadBps=0))[0] == 409, "policy mutation")
        if entry_id == usd:
            partial = ops.request(57329, path, reviewer)[1]["data"]["allocations"][1]
            require(partial["overhead"] is None and partial["afterOverhead"] is None, "premature allocation")
    status, reviewed = ops.request(57329, path, reviewer)
    require(status == 200 and reviewed["data"]["totals"] == ledger["totals"], "direct totals changed")
    require(reviewed["data"]["allocations"] == [
        dict(currency="KWD", lines=1, reviewed=1, overhead="1.852", afterOverhead="6.482"),
        dict(currency="USD", lines=2, reviewed=2, overhead="3.00", afterOverhead="7.00"),
    ], "reviewed allocation")
    print("PASS independent shift review, duplicate and changed requests, denied self-review, overhead",
          reviewed["data"]["allocations"])


if __name__ == "__main__":
    exercise()
