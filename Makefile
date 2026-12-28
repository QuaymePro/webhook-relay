# Webhook Relay — developer commands.
# `make help` lists everything. Requires Docker only for the container targets.
SHELL := /bin/sh

.PHONY: help up down logs build migrate seed test test-api test-worker test-integration test-e2e test-load fmt vet typecheck psql redis-cli

help: ## List available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

up: ## Build and start the full stack (Postgres, Redis, API, dispatcher, workers, Prometheus)
	docker compose up -d --build
	@echo "API:        http://localhost:3000"
	@echo "Metrics:    http://localhost:3000/metrics"
	@echo "Prometheus: http://localhost:9090"

down: ## Stop the stack and delete volumes (fresh database next start)
	docker compose down -v --remove-orphans

logs: ## Follow logs from all services
	docker compose logs -f --tail=100

build: ## Build container images
	docker compose build

migrate: ## Apply SQL migrations against DATABASE_URL
	cd api && npm run migrate

seed: ## Create a demo tenant + API key (prints the key once)
	cd api && npm run seed

test: test-api test-worker ## Run API unit tests + Go unit tests (no external services)

test-api: ## Run API unit tests
	cd api && npm run test:unit

test-worker: ## Run Go unit tests
	cd worker && go test ./... -count=1

typecheck: ## TypeScript typecheck
	cd api && npm run typecheck

vet: ## Go vet
	cd worker && go vet ./...

fmt: ## Format Go code
	cd worker && go fmt ./...

test-integration: ## Run API integration tests (needs Postgres; starts it with `make up` or compose)
	cd api && npm run test:integration

test-e2e: ## Run the containerised end-to-end suite (delivery, retry, SSRF, idempotency)
	docker compose -f e2e/docker-compose.e2e.yml up --build --abort-on-container-exit --exit-code-from e2e-tests
	docker compose -f e2e/docker-compose.e2e.yml down -v --remove-orphans

test-load: ## Run the k6 load test (needs API_KEY from `make seed` and k6 installed)
	k6 run loadtest/k6/ingest.js

psql: ## Open psql against the compose Postgres
	docker compose exec postgres psql -U relay -d relay

redis-cli: ## Open redis-cli against the compose Redis
	docker compose exec redis redis-cli
