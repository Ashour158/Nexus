"""Run against the disposable pilot26 stack from its private deployment directory.
Requires seeded crm26 seats, an isolated Desk tenant, explicit account/contact sharing,
the pilot password file, and local-only API ports. Creates synthetic cases and replies.
"""

import pathlib
import json
import uuid
import urllib.request as u
import urllib.error as e
import os
import sys


class LocalOnly(u.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


client = u.build_opener(u.ProxyHandler({}), LocalOnly)
if os.getenv("NEXUS_ACCEPTANCE") != "pilot26":
    raise SystemExit("Requires NEXUS_ACCEPTANCE=pilot26")
os.umask(0o077)
errors = []


def req(port, path, token=None, data=None, method=None):
    headers = {"content-type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    q = u.Request(
        f"http://127.0.0.1:{port}" + path,
        headers=headers,
        data=None if data is None else json.dumps(data).encode(),
        method=method,
    )
    try:
        res = client.open(q, timeout=18)
    except e.HTTPError as f:
        res = f
    raw = res.read()
    try:
        out = json.loads(raw)
    except (ValueError, UnicodeError):
        out = {}
    return res.status, out.get("data", out) if isinstance(out, dict) else out


def check(label, observed, expected):
    if observed != expected:
        errors.append(label)
        print("FAIL", label, observed, "expected", expected)


def login(role):
    if (
        role
        not in "SUPER_ADMIN ADMIN SALES_MANAGER SALES_REP FINANCE CUSTOMER_SUCCESS MARKETING READ_ONLY".split()
    ):
        raise SystemExit("Unexpected role")
    code, data = req(
        57300,
        "/api/v1/auth/login",
        data={
            "email": role.lower() + "@example.test",
            "password": pathlib.Path("keys/test-password").read_text(),
            "workspaceSlug": "crm26",
        },
    )
    if code != 200 or "accessToken" not in data:
        print("LOGIN", role, code)
        return
    return data["accessToken"]


root = "/api/v1/accounts/acme26/desk"


def run(role):
    t = login(role)
    if not t:
        errors.append("login")
        return
    view = role in ["SUPER_ADMIN", "ADMIN", "SALES_MANAGER", "CUSTOMER_SUCCESS"]
    post = role in ["SUPER_ADMIN", "ADMIN", "CUSTOMER_SUCCESS"]
    review = role in ["SUPER_ADMIN", "ADMIN", "SALES_MANAGER"]
    a, people = req(57301, root, t)
    b, summary = req(57301, root + "?contactId=salma26", t)
    c, queue = req(57301, root + "/referrals?contactId=salma26", t)
    d, _ = req(57301, root + "?contactId=outsider", t)
    print(role, "picker", a, "history", b, "referrals", c, "unknown person", d)
    for n, got, exp in [
        ("picker", a, view),
        ("history", b, view),
        ("reviews", c, review),
        ("outsider", d, False),
    ]:
        check(role + " " + n, got, 200 if exp else 403)
    if view and a == 200:
        check(
            "visible identities",
            sorted(p["id"] for p in people.get("contacts", [])),
            ["rana26", "salma26"],
        )
    payload = dict(
        intentId=str(uuid.uuid4()),
        contactId="salma26",
        subject="Installation " + role,
        description="Pilot test only",
        priority="MEDIUM",
    )
    if not post:
        check(role + " create", req(57301, root, t, payload)[0], 403)
        return
    if b != 200:
        return
    code, row = req(57301, root, t, payload)
    check("create", code, 200)
    if code != 200:
        return
    case = row["case"]["id"]

    def match(label, response):
        code, obj = response
        check(label, code, 200)
        check(label + " same id", obj.get("case", {}).get("id") == case, True)

    match("same submission", req(57301, root, t, payload))
    match(
        "recovery",
        req(
            57301,
            root + "/recover",
            t,
            dict(contactId="salma26", intentId=payload["intentId"]),
        ),
    )
    check(
        "mutated retry",
        req(57301, root, t, dict(payload, subject="Different subject"))[0],
        409,
    )
    for contact in ["salma26", "rana26"]:
        path = "?contactId=" + contact + "&caseId=" + case
        own = contact == "salma26"
        thread = req(57301, root + "/conversation" + path, t)
        check("thread " + contact, thread[0], 200 if own else 404)
        verify = req(57301, root + "/service-case" + path, t)
        check(
            "estimate " + contact, verify[0], (200 if own else 404) if review else 403
        )
        if verify[0] == 200:
            check(
                "matched source",
                verify[1].get("deskTenantId") == "desk26"
                and verify[1].get("caseId") == case,
                True,
            )
    reply = dict(
        contactId="salma26",
        caseId=case,
        intentId=str(uuid.uuid4()),
        body="Customer-visible pilot reply",
    )
    status, msg = req(57301, root + "/reply", t, reply)
    check("public reply", status, 200)
    if status == 200:
        check(
            "reply replay",
            req(57301, root + "/reply", t, reply)[1].get("message") == msg["message"],
            True,
        )
    check(
        "other requester clean",
        req(57301, root + "?contactId=rana26", t)[1].get("total"),
        0,
    )
    print(role, "case recovery and cross-contact assertions finished")


def seller_intake():
    """Requires opt-in and explicit pilot shares on the named account and contact."""
    account = "cacmepilot260000000000001"
    contact = "cbuyerpilot26000000000001"
    target = "/api/v1/accounts/" + account + "/desk"
    intake = target + "/intake"
    t = login("SALES_REP")
    if not t:
        raise SystemExit("Seller login failed")
    query = "?contactId=" + contact
    check("no seller history", req(57301, target + query, t)[0], 403)
    code, picker = req(57301, intake, t)
    check("confirmed contact", code, 200)
    check("no history fields", set(picker), {"connected", "create", "contacts", "pending", "expiresAt"})
    if code != 200:
        return
    key = dict(contactId=contact, intentId=str(uuid.uuid4()))
    body = dict(**key, subject="Seller assistance " + key["intentId"], description="Pilot handoff", priority="HIGH")
    check("unconfirmed", req(57301, intake, t, {**body, "contactId": "unknown"})[0], 403)
    # Discard the first delivery before consuming its receipt.
    request = u.Request("http://127.0.0.1:57301" + intake, data=json.dumps(body).encode(),
                        headers={"Authorization": "Bearer " + t, "Content-Type": "application/json"})
    with client.open(request, timeout=20) as response:
        check("accepted", response.status, 200)
    status, restored = req(57301, intake + "/recover", t, key)
    check("recover", status, 200)
    check("receipt only", set(restored), {"case"})
    check("number only", set(restored.get("case", {})), {"number"})
    check("retry", req(57301, intake, t, body), (200, restored))
    check("conflict", req(57301, intake, t, {**body, "subject": "Different issue"})[0], 409)
    check("still no history", req(57301, target + query, t)[0], 403)
    print("Seller receipt", restored.get("case", {}).get("number"))


if __name__ == "__main__":
    if sys.argv[1:] == ["--seller-intake"]:
        seller_intake()
        sys.exit(bool(errors))
    for role in (
        sys.argv[1:]
        or "SUPER_ADMIN ADMIN SALES_MANAGER SALES_REP FINANCE CUSTOMER_SUCCESS MARKETING READ_ONLY".split()
    ):
        run(role)
    print("Failures", len(errors))
    sys.exit(bool(errors))
