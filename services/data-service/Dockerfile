# -- Stage 1: Install dependencies ------------------------------------------------
FROM node:24-alpine AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat openssl
RUN corepack enable && corepack prepare pnpm@9.1.0 --activate

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/ ./packages/
COPY services/data-service/package.json ./services/data-service/

RUN pnpm install --shamefully-hoist --frozen-lockfile --filter @nexus/data-service...

# -- Stage 2: Build ----------------------------------------------------------------
FROM deps AS builder
COPY services/data-service/ ./services/data-service/
COPY packages/ ./packages/

RUN pnpm --filter @nexus/data-service run db:generate
RUN pnpm --filter @nexus/data-service... run build

# -- Stage 3: Production runner ----------------------------------------------------
RUN find /app/services -path "*/src/*" -type f ! -name "*.ts" | while read f; do d="${f%/src/*}/dist/${f#*/src/}"; mkdir -p "$(dirname "$d")"; cp "$f" "$d"; done

FROM node:24-alpine AS runner
WORKDIR /app

RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 service

COPY --from=builder --chown=service:nodejs /app/services/data-service/dist ./dist
COPY --from=builder --chown=service:nodejs /app/services/data-service/package.json ./package.json
COPY --from=builder --chown=service:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=service:nodejs /app/packages ./packages

RUN apk add --no-cache openssl && ln -sf /app/node_modules /node_modules
RUN mkdir -p /var/lib/nexus/audit-spool && chown 1001:1001 /var/lib/nexus/audit-spool && chmod 0700 /var/lib/nexus/audit-spool
USER service
EXPOSE 3015
ENV NODE_ENV=production PORT=3015

HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3015/health || exit 1

CMD ["node", "dist/index.js"]
