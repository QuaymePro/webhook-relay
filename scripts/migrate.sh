#!/bin/sh
# Applies all SQL migrations. Idempotent + safe under concurrent starts
# (advisory lock inside api/src/db/migrate.ts).
set -eu

cd "$(dirname "$0")/.."

if [ ! -d api/node_modules ]; then
  echo "api/node_modules missing; run 'npm --prefix api install' first" >&2
  exit 1
fi

exec npm --prefix api run migrate
