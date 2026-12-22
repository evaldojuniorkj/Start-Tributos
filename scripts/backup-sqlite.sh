#!/usr/bin/env bash
# Cópia de segurança online e consistente do SQLite WAL do Start Tributos.
# Nunca copie data/tributos.sqlite com `cp` enquanto a API estiver rodando.
set -euo pipefail

ORIGEM="${1:-$(dirname "$0")/../data/tributos.sqlite}"
DEST_DIR="${2:-$(dirname "$0")/../data/backups}"
mkdir -p "$DEST_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
SAIDA="$DEST_DIR/tributos-$STAMP.sqlite"

if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$ORIGEM" ".timeout 5000" ".backup '$SAIDA'"
else
  node -e "
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA busy_timeout = 5000;');
    const destino = process.argv[2].replace(/'/g, \"''\");
    db.exec(\`VACUUM INTO '\${destino}'\`);
    db.close();
  " "$ORIGEM" "$SAIDA"
fi
echo "Backup criado: $SAIDA ($(du -h "$SAIDA" | cut -f1))"
