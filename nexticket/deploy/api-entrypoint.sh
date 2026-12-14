#!/bin/sh
# Starts the NexTicket API. Database migrations run first (they take a MySQL lock, so several
# replicas starting together apply them once). Set MIGRATE_ON_START=false to run them by hand.
# With arguments, runs that command instead (e.g. `docker compose run --rm api node
# dist/cli/backup.js list`), so maintenance commands never start a second server.
set -eu
if [ "$#" -gt 0 ]; then
  exec "$@"
fi
if [ "${MIGRATE_ON_START:-true}" = "true" ]; then
  node dist/cli/migrate.js up
fi
exec node dist/index.js
