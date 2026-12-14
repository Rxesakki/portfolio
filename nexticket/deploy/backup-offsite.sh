#!/usr/bin/env bash
# Copies NexTicket's backup files to another machine (Module 20: off-server copies).
# The files are already encrypted, so the target can be ordinary storage. Copies are
# append-only: files removed here by the retention policy are NOT deleted on the target,
# so a compromised server can't wipe its off-site history. Prune the target separately.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./nexticket.env; set +a
: "${OFFSITE_TARGET:?set OFFSITE_TARGET in nexticket.env}"
SRC="${DATA_DIR:-/srv/nexticket}/backups/"
SSH=(ssh -o BatchMode=yes -o StrictHostKeyChecking=yes)
[ -n "${OFFSITE_SSH_KEY:-}" ] && SSH+=(-i "$OFFSITE_SSH_KEY")
# Only finished files (*.ntbk); a backup still being written is *.ntbk.part.
rsync -a --ignore-existing --include='*.ntbk' --exclude='*' -e "${SSH[*]}" "$SRC" "$OFFSITE_TARGET"
echo "$(date -u +%FT%TZ) off-site copy done"
