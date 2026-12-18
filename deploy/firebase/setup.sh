#!/usr/bin/env bash
# PMPia Firebase 설치 — 처음 한 번만. (Cloud Shell 또는 gcloud 로그인된 PC 에서)
#   bash deploy/firebase/setup.sh
# 하는 일: API 켜기 → 데이터 버킷 → 서비스 계정 · 권한 → 비밀값(Secret Manager)
# 다시 돌려도 이미 있는 것은 건너뜀.
. "$(dirname "$0")/_common.sh"

echo "== API 켜기"
$G services enable run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com storage.googleapis.com

echo "== 버킷 gs://$BUCKET"
$G storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 || \
  $G storage buckets create "gs://$BUCKET" --location="$REGION" --uniform-bucket-level-access

echo "== 서비스 계정 $SA"
$G iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  $G iam service-accounts create pmpia-run --display-name="PMPia Cloud Run"
$G storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$SA" --role=roles/storage.objectAdmin >/dev/null

secret() {   # 이름, 설명
  if $G secrets describe "$1" >/dev/null 2>&1; then echo "  $1: 이미 있음"; return; fi
  read -r -s -p "  $2: " v; echo
  [ -n "$v" ] || { echo "  비어 있으면 안 됩니다."; exit 1; }
  printf '%s' "$v" | $G secrets create "$1" --data-file=- >/dev/null
  $G secrets add-iam-policy-binding "$1" --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor >/dev/null
}
echo "== 비밀값"
secret pmpia-admin-password "DB 가 비어 있을 때만 쓰는 첫 관리자(admin) 비밀번호"
secret pmpia-reset-password "관리자가 '비밀번호 초기화' 할 때 넣는 임시 비밀번호"

echo
echo "준비 끝. 다음: (데이터 옮길 때) 설치 안내 5절 → bash deploy/firebase/deploy.sh"
