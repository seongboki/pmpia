# setup.sh · deploy.sh 공통: config.env 읽기
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
[ -f "$HERE/config.env" ] || { echo "deploy/firebase/config.env 가 없습니다. config.env.example 을 복사해 채우세요."; exit 1; }
set -a; . "$HERE/config.env"; set +a
: "${PROJECT:?config.env 에 PROJECT 를 넣으세요}"
: "${PUBLIC_URL:?config.env 에 PUBLIC_URL 을 넣으세요}"
REGION="${REGION:-asia-northeast3}"; SERVICE="${SERVICE:-pmpia}"
BUCKET="${BUCKET:-pmpia-data-$PROJECT}"; MAX_FILE_MB="${MAX_FILE_MB:-30}"; PROXY_HOPS="${PROXY_HOPS:-1}"
SA="pmpia-run@$PROJECT.iam.gserviceaccount.com"
G="gcloud --project=$PROJECT --quiet"
