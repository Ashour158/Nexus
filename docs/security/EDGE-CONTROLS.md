# Edge controls

What refuses a request, in the order a request meets it on this stack.

| Order | Control | Where | Refuses |
| --- | --- | --- | --- |
| 1 | Caddy `@internal` and `@internal_bare` | `infrastructure/caddy/Caddyfile` | `/(api|bff)/<domain>/internal/` and `/internal/`, answered 404 before any upstream sees it |
| 2 | Internal-route guard | `packages/service-utils/src/server.ts` | the same paths again, in-process, if a request reaches a service another way |

Both are in the request path: `docker-compose.yml` runs the `caddy` service, and every service is built through `createService`.

`infrastructure/nginx/nginx.conf` carries an internal-route regex and is not a control in this stack. There is no nginx service in `docker-compose.yml`, so nothing loads that file and its regex is not in the request path: it refuses nothing. Do not count it as one, and do not reason about the surface from it.
