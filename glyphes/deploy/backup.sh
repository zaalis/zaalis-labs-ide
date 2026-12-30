#!/usr/bin/env bash
# Bring the Glyphes backups to this computer: the last daily copies of the
# database, the users' files and the key that opens the sealed secrets.
# Usage (Git Bash):  bash glyphes/deploy/backup.sh <vm-ip> [ssh-key] [folder]
# The archive holds private data and its key: keep it on an encrypted disk.
#
# To restore on a VM prepared with setup-vm.sh:
#   sudo systemctl stop glyphes
#   sudo tar -xzf glyphes-backup.tgz -C /var/lib/glyphes
#   sudo rm -f /var/lib/glyphes/glyphes.db-wal /var/lib/glyphes/glyphes.db-shm
#   sudo cp /var/lib/glyphes/backups/glyphes-<day>.db /var/lib/glyphes/glyphes.db
#   sudo chown -R glyphesd:glyphesd /var/lib/glyphes && sudo systemctl start glyphes
set -euo pipefail
IP="${1:?usage: backup.sh <vm-ip> [ssh-key] [folder]}"
KEY="${2:-$HOME/.ssh/zaalis_glyphes}"
DIR="${3:-$HOME/glyphes-backups}"
umask 077
mkdir -p "$DIR"
OUT="$DIR/glyphes-$(date +%Y-%m-%d-%H%M).tgz"
trap 'rm -f "$OUT.partial"' EXIT
# master.key is absent when the key comes from GLYPHES_MASTER_KEY.
ssh -i "$KEY" -o StrictHostKeyChecking=accept-new "glyphes@$IP" \
  'sudo sh -c "cd /var/lib/glyphes && tar -czf - backups files \$(ls master.key 2>/dev/null)"' > "$OUT.partial"
tar -tzf "$OUT.partial" | grep -q '^backups/glyphes-.*\.db$' || { echo "no database copy in the archive" >&2; exit 1; }
mv "$OUT.partial" "$OUT"
echo "saved: $OUT"
