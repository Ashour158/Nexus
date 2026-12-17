# Edge controls

What refuses a request, in the order a request meets it on this stack.

| Order | Control | Where | Refuses |
| --- | --- | --- | --- |
| 1 | Caddy `@internal` and `@internal_bare` | `infrastructure/caddy/Caddyfile` | `/(api|bff)/<domain>/internal/` and `/internal/`, answered 404 before any upstream sees it |
| 2 | Internal-route guard | `packages/service-utils/src/server.ts` | the same paths again, in-process, if a request reaches a service another way |

Both are in the request path: `docker-compose.yml` runs the `caddy` service, and every service is built through `createService`.

`infrastructure/nginx/nginx.conf` carries an internal-route regex and is not a control in this stack. There is no nginx service in `docker-compose.yml`, so nothing loads that file and its regex is not in the request path: it refuses nothing. Do not count it as one, and do not reason about the surface from it.

## Client addresses and rate limits

Keep Caddy in front of the application. It replaces client-provided `X-Forwarded-For` with the peer address. The integration API receives traffic directly from Caddy and most other services receive traffic from the web container. Both Compose profiles resolve the configured names `caddy,web` at startup and every 30 seconds. A failed lookup removes the previous addresses for that name. A service then uses the socket peer until a trusted proxy becomes available. This can group several callers into one rate-limit bucket, so check internal DNS if legitimate clients start seeing 429 responses together.

For other deployments, set `TRUST_PROXY_HOSTS` to a comma-separated list of proxy names on a trusted internal DNS zone or `TRUST_PROXY_CIDRS` to specific proxy IP addresses or dedicated proxy subnets. Keep unrelated workloads outside those subnets. With neither variable defined, only loopback is trusted. Compose sets the CIDR list to empty by default.

`TRUST_PROXY_HOPS` caps the number of trusted hops at one by default. Increase it only for a known proxy chain where every intermediary validates forwarded addresses. Set it to `0` to use only the socket peer. A hop count by itself never confers trust.
