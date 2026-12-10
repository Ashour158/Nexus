.PHONY: dev infra prod stop build test test-watch lint typecheck db-migrate db-seed certs clean logs backup restore k8s-deploy k8s-delete helm-install helm-upgrade load-test graphql-compose kong-reload

dev: infra
	pnpm dev

infra:
	docker compose up -d postgres redis kafka zookeeper meilisearch minio clickhouse keycloak kong
	@echo "⏳ Waiting for infrastructure..."
	@sleep 10
	@echo "✅ Infrastructure ready"

prod: certs
	docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --wait
	@echo "✅ NEXUS running at https://localhost"

stop:
	docker compose down

build:
	pnpm build

test:
	pnpm test

test-watch:
	pnpm test --watch

lint:
	pnpm lint

typecheck:
	pnpm typecheck

db-migrate:
	@bash scripts/migrate-all.sh

db-seed:
	@bash scripts/seed-dev.sh

certs:
	@if [ ! -f infrastructure/nginx/certs/nexus.crt ]; then \
		bash infrastructure/nginx/generate-certs.sh; \
	else \
		echo "Certs already exist — skipping"; \
	fi

logs:
	docker compose logs -f --tail=100

logs-%:
	docker compose logs -f --tail=100 $*

# GraphQL Federation
graphql-compose:
	cd services/graphql-gateway && pnpm compose

graphql-dev:
	cd services/graphql-gateway && pnpm dev

# Kong API Gateway
kong-reload:
	docker compose restart kong

kong-logs:
	docker compose logs -f kong

# Kubernetes
k8s-deploy:
	kubectl apply -f infrastructure/k8s/

k8s-delete:
	kubectl delete -f infrastructure/k8s/

k8s-status:
	kubectl get pods,services,ingress -n nexus-system

# Helm
helm-install:
	helm install nexus-crm infrastructure/helm/nexus-crm -n nexus-system --create-namespace

helm-upgrade:
	helm upgrade nexus-crm infrastructure/helm/nexus-crm -n nexus-system

helm-delete:
	helm uninstall nexus-crm -n nexus-system

# Load Testing
load-test:
	k6 run tests/load/api-load-test.js

load-test-prod:
	k6 run -e BASE_URL=https://api.nexus-crm.com tests/load/api-load-test.js

# Development setup
setup-dev:
	@bash scripts/setup-dev-env.sh

# Monitoring
monitoring-up:
	docker compose up -d prometheus grafana

monitoring-down:
	docker compose down prometheus grafana

# Full platform
platform-up: infra
	@echo "🚀 Starting NEXUS CRM platform..."
	docker compose up -d
	@echo "⏳ Waiting for services to be healthy..."
	@sleep 30
	@echo "✅ NEXUS CRM platform ready!"
	@echo "🌐 Web UI: http://localhost:3100"
	@echo "🚪 API Gateway: http://localhost:8000"
	@echo "📊 GraphQL: http://localhost:4000/graphql"
	@echo "👑 Kong Admin: http://localhost:8001"
	@echo "📈 Grafana: http://localhost:3001"

platform-down:
	docker compose down

clean:
	docker compose down -v --remove-orphans
	pnpm clean
	@echo "✅ Clean complete. Run 'make dev' to start fresh."

# ─── Production operations (see docs/runbooks/PRODUCTION_DEPLOY.md) ─────────
# These all run on the production host and read the runtime dotenv outside the
# repository (default /etc/nexus/prod.env).

preflight: ## Check this host can deploy, without changing anything
	@bash scripts/prod/preflight.sh

deploy-dry-run: ## Full deploy rehearsal: every check, no changes
	@bash scripts/prod/deploy.sh --dry-run

deploy: ## Deploy the current commit to this host
	@bash scripts/prod/deploy.sh

deploy-build: ## Deploy, building images on this host instead of pulling them
	@bash scripts/prod/deploy.sh --images build

rollback: ## Roll back to the last known-good release
	@bash scripts/rollback.sh

rollback-drill: ## Prove the recorded rollback target is still deployable
	@bash scripts/prod/rollback-drill.sh

snapshot: ## Take a verified Postgres snapshot before touching anything
	@bash scripts/db/pg-backup.sh --label manual

restore-drill: ## Restore the newest snapshot into scratch and compare counts
	@bash scripts/db/pg-restore-drill.sh

backup: ## Nightly full-stack encrypted backup (Postgres/ClickHouse/Meili/MinIO)
	@bash scripts/nexus-backup.sh

backup-drill: ## Restore the newest nightly artifact into scratch
	@bash scripts/prod/backup-verify.sh

backup-freshness: ## Fail if the newest backup or drill is too old
	@bash scripts/check-backup-freshness.sh

health: ## Check every service's /health
	@bash scripts/run-healthcheck.sh

secrets-init: ## Generate /etc/nexus/prod.env (nothing secret is printed)
	@bash scripts/prod/secrets-init.sh

alert-routing: ## Render the Alertmanager config with real credentials
	@bash scripts/prod/render-alertmanager.sh

migrate: ## Apply pending Prisma migrations (docker-only)
	@bash scripts/prod/migrate.sh --create-missing-dbs

kafka-topics: ## Bootstrap Kafka topics with correct partition/RF config
	pnpm tsx scripts/bootstrap-kafka-topics.ts
