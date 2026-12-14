#!/usr/bin/env bash
# Creates NexTicket's secrets in the fleet secret store, once. Existing values are kept:
# replacing the encryption key would make backups and stored mailbox secrets unreadable.
# Nothing is printed, written to disk or kept in shell history.
set -euo pipefail
command -v fleet-secret >/dev/null || { echo "fleet-secret is not on PATH" >&2; exit 1; }

gen() { node -e "process.stdout.write(require('crypto').randomBytes(+process.argv[1]).toString(process.argv[2]))" "$1" "$2" 2>/dev/null \
        || openssl rand "-$2" "$1" | tr -d '\n=' ; }

ensure() { # name bytes encoding
  # Checks for a value without printing it; an empty or missing slot is filled.
  if [ -n "$(fleet-secret get "$1" 2>/dev/null || true)" ]; then
    echo "kept    $1"
  else
    gen "$2" "$3" | fleet-secret set "$1"
    echo "created $1"
  fi
}

ensure nexticket_db_password          32 base64url
ensure nexticket_mysql_root_password  32 base64url
ensure nexticket_encryption_key       32 base64   # exactly 32 bytes, base64
ensure nexticket_jwt_secret           48 base64url
ensure nexticket_setup_token          24 hex
echo "Keep a copy of nexticket_encryption_key somewhere safe and separate from the backups."
