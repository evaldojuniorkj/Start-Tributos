#!/usr/bin/env bash
# Cópia de segurança online e consistente do SQLite WAL do Start Tributos.
# Nunca copie data/tributos.sqlite com `cp` enquanto a API estiver rodando.
set -euo pipefail

ORIGEM="${1:-$(dirname "$0")/../data/tributos.sqlite}"
DEST_DIR="${2:-$(dirname "$0")/../data/backups}"
mkdir -p "$DEST_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
SAIDA="$DEST_DIR/tributos-$STAMP.sqlite"

sqlite3 "$ORIGEM" ".timeout 5000" ".backup '$SAIDA'"
echo "Backup criado: $SAIDA ($(du -h "$SAIDA" | cut -f1))"
