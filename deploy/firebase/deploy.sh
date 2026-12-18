#!/usr/bin/env bash
# PMPia Firebase 배포 — 처음 설치와 새 판 올리기 모두 이것 하나로.
#   bash deploy/firebase/deploy.sh
# 순서: (이미 돌고 있으면) 인스턴스 0 으로 → 옛 서버가 DB 마지막 복제를 끝내고 꺼짐 → 새 판 배포(인스턴스 1) → Hosting 배포
# SQLite 는 서버 1대만 써야 하므로 겹치지 않게 1~2분 끊김을 감수함.
. "$(dirname "$0")/_common.sh"

if $G run services describe "$SERVICE" --region="$REGION" >/dev/null 2>&1; then
  echo "== 지금 서버 멈춤 (인스턴스 0)"
  $G run services update "$SERVICE" --region="$REGION" --scaling=0
  sleep 20   # 옛 인스턴스 종료 · Litestream 마지막 동기화 시간
fi

echo "== Cloud Run 배포 (소스 → Cloud Build 로 컨테이너 빌드)"
cd "$ROOT"
$G run deploy "$SERVICE" --source . --region="$REGION" --service-account="$SA" \
  --scaling=1 --no-cpu-throttling --cpu=1 --memory=1Gi --concurrency=80 --timeout=300 \
  --execution-environment=gen2 --allow-unauthenticated \
  --add-volume="name=gcs,type=cloud-storage,bucket=$BUCKET,mount-options=uid=1000;gid=1000" \
  --add-volume-mount="volume=gcs,mount-path=/gcs" \
  --set-env-vars="LITESTREAM_REPLICA_URL=gs://$BUCKET/litestream,PMPIA_SEED_DB=/gcs/seed/pmpia.db,PMPIA_FILE_DIR=/gcs/files,PMPIA_BACKUP_DIR=/gcs/backups,PMPIA_COOKIE_NAME=__session,PMPIA_PROXY_HOPS=$PROXY_HOPS,PMPIA_MAX_FILE_MB=$MAX_FILE_MB,PMPIA_PUBLIC_URL=$PUBLIC_URL" \
  --set-secrets="PMPIA_ADMIN_PASSWORD=pmpia-admin-password:latest,PMPIA_RESET_PASSWORD=pmpia-reset-password:latest"

echo "== 서버 켜짐 확인"
URL=$($G run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/config" || true)
  [ "$code" = 200 ] && { echo "  $URL/api/config → 200"; break; }
  sleep 5
done
[ "${code:-}" = 200 ] || { echo "서버가 응답하지 않습니다. 로그: gcloud run services logs read $SERVICE --region=$REGION --project=$PROJECT"; exit 1; }

echo "== Firebase Hosting 배포"
cd "$HERE"
sed -e "s/\"serviceId\": \"pmpia\"/\"serviceId\": \"$SERVICE\"/" -e "s/\"region\": \"asia-northeast3\"/\"region\": \"$REGION\"/" firebase.json > firebase.gen.json
firebase deploy --only hosting --project "$PROJECT" --config firebase.gen.json
rm -f firebase.gen.json
echo
echo "끝. 접속: $PUBLIC_URL (도메인 연결 전이면 https://$PROJECT.web.app)"
