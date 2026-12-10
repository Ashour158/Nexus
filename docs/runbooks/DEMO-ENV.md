# Demo and staging environment

The goal is a URL with a real certificate that can be shown to a prospect while
the product is being consolidated. Three ways to get there, cheapest first.

Everything below assumes the stack is already running from
`docker-compose.yml` on the host and that the web app answers on port 3100.
The Caddy service in that compose file is already configured to terminate TLS
for `$DOMAIN` and proxy to the web container; nothing needs to be written.

---

## Option 1 — a certificate today, no purchase, no DNS work

`sslip.io` resolves any hostname of the form `a-b-c-d.sslip.io` to the address
`a.b.c.d`. That gives Let's Encrypt something real to issue against, so the
existing Caddy profile can serve HTTPS immediately.

```bash
cd /opt/nexus
export DOMAIN=203-0-113-10.sslip.io    # replace with the host's address, dots as dashes
docker compose --profile prod up -d caddy
curl -sI "https://$DOMAIN" | head -1
```

Cost: nothing. Time: two minutes.

Caveats, and they matter:

- The name is not yours and cannot be kept.
- Let's Encrypt rate limits apply per registered domain, and `sslip.io` is
  shared with everyone else using it, so issuance or renewal can fail through
  no fault of yours.
- It still publishes the host's address, which is the thing we just removed
  from the documentation.
- Treat it as a URL for a screen-share, not a permanent demo.

---

## Option 2 — the durable cheap answer: Cloudflare Tunnel

A tunnel gives a real certificate, hides the host's address completely, and
needs no inbound port open. That last part also removes the exposed-port
problem that made the plain HTTP deployment a target.

```bash
# once, on the host
curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 \
  -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared
cloudflared tunnel login                      # browser, authorises one zone
cloudflared tunnel create nexus-demo
cloudflared tunnel route dns nexus-demo demo.example.com
cloudflared tunnel run --url http://127.0.0.1:3100 nexus-demo
```

Run it under systemd or as a compose service so it survives a reboot. If the
tunnel needs to be reproducible, use a named tunnel with a credentials file
kept as a secret, not a quick tunnel.

Cost: nothing on the Cloudflare free plan, plus the domain. Time: about 15
minutes, most of it DNS.

What it buys beyond the certificate: no inbound 80/443, no host address in any
document or DNS record, and the ability to move the demo to another machine
without changing the URL.

---

## Option 3 — a real hostname with the existing Caddy

The intended production path, and the right one once the demo has a name worth
keeping.

```bash
# DNS: A record for demo.example.com -> the host address
cd /opt/nexus
export DOMAIN=demo.example.com
docker compose --profile prod up -d caddy
```

Open 80 and 443 in the DigitalOcean firewall. Caddy obtains and renews the
certificate and sets HSTS.

Cost: a domain, roughly 10 to 15 USD a year. Time: 20 minutes plus DNS
propagation.

---

## Recommendation

Use Option 1 to have something to show today, and Option 2 as the address that
goes into a proposal. Option 3 is where this ends up, but it should not block a
demo this week.

---

## Keep the demo off the pilot's data

Whatever the option, run the demo as its own compose project so a demo mistake
cannot touch a real customer:

```bash
docker compose -p nexus-demo -f docker-compose.yml up -d
```

That gives a separate container namespace and separate volumes. It does not
give separate databases if the `.env` points at the same Postgres instance, so
either point the demo project at its own database or seed it with synthetic
data and say so on the screen when you show it.

## What this needs from the owner

1. **A hostname decision.** Either accept a `sslip.io` name for now (nothing
   needed from you), or provide a domain and a Cloudflare account for the
   tunnel, or point a DNS record at the host.
2. **One person with SSH to the host,** to run the commands above. The
   workflows in this repository expect `SSH_HOST`, `SSH_USER` and `SSH_KEY`
   secrets; if those are already set, the deploy can be done from CI instead.
3. **A decision on where the demo lives.** Same host as the pilot (cheap, one
   command) or a second small droplet (about 6 to 12 USD a month, and a demo
   cannot affect the pilot). I would use the same host while there is no paying
   customer and move it the week there is one.
4. **Confirmation that the demo may be public.** A URL on the open internet
   with a login page will be found by scanners. That is acceptable for a demo
   with synthetic data and unacceptable for anything else.
