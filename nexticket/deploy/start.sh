#!/usr/bin/env bash
# Builds (if needed) and starts NexTicket. Secrets are fetched from the fleet secret store
# into this process only and handed to Docker as secrets; they never touch .env files.
#   deploy/start.sh            # start or update
#   deploy/start.sh --build    # force a rebuild of the images
set -euo pipefail
cd "$(dirname "$0")"
[ -f nexticket.env ] || { echo "Create deploy/nexticket.env from nexticket.env.example first" >&2; exit 1; }
set -a; . ./nexticket.env; set +a

load() { # VAR secret-name
  if [ -z "${!1:-}" ]; then
    command -v fleet-secret >/dev/null || { echo "$1 is not set and fleet-secret is not available" >&2; exit 1; }
    export "$1=$(fleet-secret get "$2")"
  fi
  [ -n "${!1}" ] || { echo "Secret $2 is empty (run deploy/init-secrets.sh)" >&2; exit 1; }
}
load NEXTICKET_DB_PASSWORD         nexticket_db_password
load NEXTICKET_MYSQL_ROOT_PASSWORD nexticket_mysql_root_password
load NEXTICKET_ENCRYPTION_KEY      nexticket_encryption_key
load NEXTICKET_JWT_SECRET          nexticket_jwt_secret
load NEXTICKET_SETUP_TOKEN         nexticket_setup_token

# Data folders, owned by the container's "node" user (uid 1000).
DATA_DIR="${DATA_DIR:-/srv/nexticket}"
mkdir -p "$DATA_DIR/storage" "$DATA_DIR/backups" "$DATA_DIR/acme" "$DATA_DIR/desktop"
chown 1000:1000 "$DATA_DIR/storage" "$DATA_DIR/backups"
chmod 0700 "$DATA_DIR/storage" "$DATA_DIR/backups"

docker compose --env-file nexticket.env up -d --wait "$@"
docker compose --env-file nexticket.env ps
