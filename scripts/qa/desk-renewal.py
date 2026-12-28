"""Test one support referral, two decisions and seller renewal movement.
Run inside pilot26 next to desk-deployed.py. Uses only seeded identities and
a synthetic open case on the pilot renewal account. Creates one visible deal.
"""

import importlib.util
import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
import json
import urllib.error as e
import urllib.request as u

if (
    os.getenv("NEXUS_ACCEPTANCE") != "pilot26"
    or Path.cwd() != Path("/srv/nexus-accept-450-9")
    or not __debug__
):
    raise SystemExit("Run in the private pilot with assertions enabled")
spec = importlib.util.spec_from_file_location(
    "pilot", Path(__file__).with_name("desk-deployed.py")
)
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)
req = pilot.req
account = "cacmepilot260000000000001"
person = "cbuyerpilot26000000000001"
actor = "creppilot2700000000000001"
manager = "cmanagerpilot260000000001"
p = "/api/v1/accounts/" + account + "/desk"
que = p + "/referrals"
suffix = "?contactId=" + person
password = Path("keys/test-password").read_text()


def login(name):
    code, data = req(
        57300,
        "/api/v1/auth/login",
        data={
            "email": name + "@example.test",
            "password": password,
            "workspaceSlug": "crm26",
        },
    )
    assert code == 200, code
    return data["accessToken"]


m = login("manager1")
s = login("seller27")
ad = login("admin")
code, history = req(57301, p + suffix, m)
assert code == 200
case = next(row["id"] for row in history["cases"] if row["status"] == "NEW")
d = "/api/v1/tickets/" + case + "/crm"


def desk():
    code, r = req(
        57401,
        "/v1/auth/login",
        data={
            "email": "team_lead@example.test",
            "tenantId": "desk26",
            "password": password,
        },
    )
    assert code == 200, code
    return r["tokens"]["accessToken"]


def peer(payload=None):
    q = u.Request(
        "http://127.0.0.1:57400" + d,
        headers={
            "x-tenant-id": "desk26",
            "authorization": "Bearer " + k,
            "content-type": "application/json",
        },
        data=json.dumps(payload).encode() if payload else None,
    )
    try:
        r = pilot.client.open(q, timeout=12)
    except e.HTTPError as err:
        r = err
    data = json.load(r)
    return r.status, data.get("data", data)


k = desk()

reason = "Renewal discussion " + str(uuid.uuid4())
payload = dict(
    accountId=account, contactId=person, reason=reason, intentId=str(uuid.uuid4())
)
for n in range(2):
    code, v = peer(payload)
    print("submit", code, list(v))
    assert code == 200
pending = [r for r in req(57301, que + suffix, m)[1] if r["reason"] == reason]
assert len(pending) == 1
receipt = pending[0]["id"]
print("receipt", receipt)
code, row = req(
    57301,
    "/api/v1/deals",
    m,
    dict(
        name=reason,
        ownerId=manager,
        amount=3400,
        currency="USD",
        pipelineId="cmy7jh98g0006kfgnqtxawu90",
        stageId="cmy7jh98h0007kfgnvtubht0y",
        accountId=account,
        expectedCloseDate=(datetime.now(timezone.utc) + timedelta(days=30))
        .isoformat()
        .replace("+00:00", "Z"),
    ),
)
print("new", code, row.get("id"), row.get("error", {}).get("message"))
assert code == 201
deal = row["id"]
for ex in [200, 409]:
    code, r = req(
        57301,
        que + "/" + receipt + suffix,
        m,
        dict(status="ACCEPTED", dealId=deal),
        "PATCH",
    )
    print("decision", code)
    assert code == ex
assert any(item["status"] == "ACCEPTED" for item in peer()[1]["referrals"])

path = "/api/v1/deals/" + deal
code, share = req(
    57301,
    "/api/v1/sharing/manual",
    ad,
    dict(
        module="account",
        recordId=account,
        granteeType="USER",
        granteeId=actor,
        accessLevel="READ",
    ),
)
assert code == 201, code
try:
    for endpoint in [
        p + suffix,
        que + suffix,
        p + "/conversation" + suffix + "&caseId=" + case,
    ]:
        assert req(57301, endpoint, s)[0] == 403
    print("restricted history verified")
    code, r = req(57301, path, m, dict(ownerId=actor), "PATCH")
    print("handoff", code, r.get("error", {}).get("message"))
    assert code == 200
    code, r = req(
        57301, path + "/stage", s, dict(stageId="cmy7jh98h0008kfgnz6tgu2pn"), "PATCH"
    )
    print("stage", code, r.get("error", {}).get("message"))
    assert code == 200
    detail = req(57301, path, s)[1]
    assert (
        detail["stageId"] == "cmy7jh98h0008kfgnz6tgu2pn" and detail["ownerId"] == actor
    )
    print("PASS seller stage and ownership")
finally:
    q = u.Request(
        "http://127.0.0.1:57301/api/v1/sharing/manual/" + share["id"],
        headers={"authorization": "Bearer " + ad},
        method="DELETE",
    )
    print("withdraw", pilot.client.open(q, timeout=12).status)
