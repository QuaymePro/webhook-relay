#!/bin/sh
# Starts the e2e stack, waits for it to become healthy, then runs the
# host-side Redis outage test (it needs the Docker CLI to stop/start Redis).
set -eu

cd "$(dirname "$0")/.."

COMPOSE_FILE="${COMPOSE_FILE:-e2e/docker-compose.e2e.yml}"
API_URL="${API_URL:-http://localhost:3000}"
RECEIVER_URL="${RECEIVER_URL:-http://localhost:4000}"
export COMPOSE_FILE API_URL RECEIVER_URL

docker compose -f "$COMPOSE_FILE" up -d --build postgres redis api dispatcher worker receiver

i=0
until curl -fsS "$API_URL/v1/health" >/dev/null 2>&1 && curl -fsS "$RECEIVER_URL/__health" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    echo "stack did not become healthy in time" >&2
    docker compose -f "$COMPOSE_FILE" ps >&2 || true
    docker compose -f "$COMPOSE_FILE" logs --tail=80 api receiver dispatcher worker >&2 || true
    exit 1
  fi
  sleep 2
done

node --test e2e/redis-failure.test.mjs
