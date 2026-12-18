#!/bin/sh
# PMPia 컨테이너 시작
#  1) LITESTREAM_REPLICA_URL 이 있으면: 로컬 DB 가 없을 때 Cloud Storage 복제본에서 복원 → 복제하면서 서버 실행
#  2) 없으면: 서버만 실행 (로컬 시험용 · 데이터는 컨테이너가 꺼지면 사라짐)
set -e
DB="${PMPIA_DATA_DIR:-/data}/pmpia.db"
mkdir -p "$(dirname "$DB")"
[ -n "$PMPIA_FILE_DIR" ] && mkdir -p "$PMPIA_FILE_DIR" || true
[ -n "$PMPIA_BACKUP_DIR" ] && mkdir -p "$PMPIA_BACKUP_DIR" || true

if [ -n "$LITESTREAM_REPLICA_URL" ]; then
  echo "[entrypoint] 복제본에서 DB 복원 확인: $LITESTREAM_REPLICA_URL"
  litestream restore -config /etc/litestream.yml -if-db-not-exists -if-replica-exists "$DB"
  # 처음 옮길 때: 복제본이 아직 없으면 지금 운영에서 뜬 DB(PMPIA_SEED_DB, 버킷의 seed/pmpia.db)로 시작
  if [ ! -f "$DB" ] && [ -n "$PMPIA_SEED_DB" ] && [ -f "$PMPIA_SEED_DB" ]; then
    echo "[entrypoint] 복제본 없음 → 시작 DB 복사: $PMPIA_SEED_DB"
    cp "$PMPIA_SEED_DB" "$DB.seed" && mv "$DB.seed" "$DB"
  fi
  export PMPIA_LITESTREAM=1
  exec litestream replicate -config /etc/litestream.yml -exec "node /app/server.js"
fi
echo "[entrypoint] LITESTREAM_REPLICA_URL 없음: 복제 없이 실행 (데이터가 남지 않음)"
exec node /app/server.js
