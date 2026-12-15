"""Stub Nexus API for the tenant-smoke harness.

Implements only the endpoints scripts/prod/tenant-smoke.sh calls: workspace
lookup, register, login, and account/contact list, create and read. State lives
in this process, so each case in the harness gets a fresh stub on its own port.

Knobs (environment): LEAK=1 lets the second tenant read the first tenant's
records; AMBIG=1 gives a fixture email two workspaces; the row-level-security
count comes from the docker shim, not from here. GET /_stats returns the row
counters the harness compares across runs.

Not a product component. Never deployed.
"""
import base64, json, os, re, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LEAK = os.environ.get("LEAK") == "1"
AMBIG = os.environ.get("AMBIG") == "1"
ST = {"users": {}, "dups": [], "accounts": [], "contacts": [], "n": 0, "tenants": 0}

def b64(o):
    return base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")

def token_for(u):
    return b64({"alg": "none"}) + "." + b64({"sub": u["id"], "tenantId": u["tenant"]}) + ".sig"

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code); self.send_header("Content-Type","application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def _tok(self):
        a = self.headers.get("Authorization","")
        t = a.split(" ",1)[1] if " " in a else ""
        try:
            p = t.split(".")[1]; p += "=" * (-len(p) % 4)
            return json.loads(base64.urlsafe_b64decode(p))
        except Exception:
            return {}
    # The smoke test drives the surface the browser drives: the same-origin
    # /bff/<domain> rewrites in apps/web/next.config.mjs, which forward to
    # /api/v1/<path> on the backing service. This stub models that rewrite, so the
    # handler table below stays the service-side one and the paths the smoke test
    # actually requests are the ones a browser would.
    def _service_path(self):
        for domain in ("auth", "crm"):
            prefix = "/bff/" + domain
            if self.path == prefix or self.path.startswith(prefix + "/") or self.path.startswith(prefix + "?"):
                return "/api/v1" + self.path[len(prefix):]
        return self.path

    def do_POST(self):
        self.path = self._service_path()
        n = int(self.headers.get("Content-Length", 0))
        b = json.loads(self.rfile.read(n) or b"{}")
        if self.path == "/api/v1/auth/register":
            ST["n"] += 1; ST["tenants"] += 1
            u = {"id": f"ckuser{ST['n']}", "tenant": f"tenant{ST['n']}", "email": b["email"],
                 "pw": b["password"], "name": b.get("companyName",""), "slug": f"ws-{ST['n']}"}
            ST["users"][b["email"]] = u
            if AMBIG:
                ST["tenants"] += 1
                ST["dups"].append({"id": f"ckuser{ST['n']}x", "tenant": f"tenant{ST['n']}x",
                                   "email": b["email"], "pw": b["password"],
                                   "name": b.get("companyName","") + "-dup", "slug": f"ws-{ST['n']}x"})
            return self._send(201, {"success": True, "data": {"accessToken": token_for(u), "refreshToken":"r"}})
        if self.path == "/api/v1/auth/login":
            u = ST["users"].get(b.get("email"))
            if not u or u["pw"] != b.get("password"):
                return self._send(401, {"success": False, "error": {"code":"INVALID_CREDENTIALS"}})
            return self._send(200, {"success": True, "data": {"accessToken": token_for(u), "refreshToken":"r"}})
        if self.path == "/api/v1/accounts":
            t = self._tok(); ST["n"] += 1
            a = {"id": f"ckacct{ST['n']}", "name": b.get("name"), "tenant": t.get("tenantId")}
            ST["accounts"].append(a)
            return self._send(201, {"success": True, "data": {"id": a["id"]}})
        if self.path == "/api/v1/contacts":
            t = self._tok(); ST["n"] += 1
            c = {"id": f"ckcon{ST['n']}", "email": b.get("email"), "tenant": t.get("tenantId"),
                 "firstName": b.get("firstName")}
            ST["contacts"].append(c)
            return self._send(201, {"success": True, "data": {"id": c["id"]}})
        return self._send(404, {"success": False})
    def do_GET(self):
        self.path = self._service_path()
        if self.path.startswith("/_stats"):
            return self._send(200, {"tenants": ST["tenants"], "accounts": len(ST["accounts"]),
                                    "contacts": len(ST["contacts"])})
        t = self._tok()
        if self.path.startswith("/api/v1/auth/workspaces"):
            email = self.path.split("email=",1)[1].split("&")[0].replace("%40","@") if "email=" in self.path else ""
            u = ST["users"].get(email)
            ws = [{"id": u["tenant"], "slug": u["slug"], "name": u["name"]}] if u else []
            ws += [{"id": d["tenant"], "slug": d["slug"], "name": d["name"]}
                   for d in ST["dups"] if d["email"] == email]
            return self._send(200, {"success": True, "data": {"workspaces": ws}})
        if self.path.startswith("/api/v1/accounts?"):
            q = self.path.split("search=",1)[1].split("&")[0].replace("%20"," ") if "search=" in self.path else ""
            rows = [a for a in ST["accounts"] if a["tenant"] == t.get("tenantId") and q in (a["name"] or "")]
            return self._send(200, {"success": True, "data": {"data": rows}})
        m = re.match(r"^/api/v1/contacts/([A-Za-z0-9]+)$", self.path)
        if m:
            c = next((x for x in ST["contacts"] if x["id"] == m.group(1)), None)
            if c and (LEAK or c["tenant"] == t.get("tenantId")):
                return self._send(200, {"success": True, "data": {"id": c["id"]}})
            return self._send(404, {"success": False})
        if self.path.startswith("/api/v1/contacts?"):
            q = self.path.split("search=",1)[1].split("&")[0].replace("%40","@") if "search=" in self.path else ""
            rows = [c for c in ST["contacts"] if c["email"] == q and (LEAK or c["tenant"] == t.get("tenantId"))]
            return self._send(200, {"success": True, "data": {"data": rows}})
        return self._send(404, {"success": False})

ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
