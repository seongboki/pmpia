# PMPia 를 Firebase 에 설치하기 (처음 보는 사람용)

이 문서 하나만 보고 PMPia 를 Firebase(Google Cloud) 에 **지금 운영과 똑같이** 설치할 수 있게 쓴 안내입니다.
필요한 파일은 모두 이 저장소에 있습니다: `Dockerfile`, `deploy/firebase/`, `tools/firebase/export-data.js`.

## 0. 한눈에

```
사용자 ─HTTPS─▶ Firebase Hosting (주소 · 인증서)
                  └ 모든 요청 ─▶ Cloud Run 서비스 "pmpia" (서울, 서버 정확히 1대)
                                  ├ /data/pmpia.db  (컨테이너 안) ──Litestream 1초마다──▶ gs://<버킷>/litestream
                                  └ /gcs = gs://<버킷> (files/ 첨부 · backups/ 하루 백업 · seed/ 처음 옮긴 DB)
```

| 단계 | 누가 · 어디서 | 명령 |
|---|---|---|
| 1. 준비물 설치 | 설치하는 사람 PC 또는 Cloud Shell | gcloud, firebase CLI |
| 2. 설정 파일 | 〃 | `deploy/firebase/config.env` |
| 3. 처음 한 번 준비 | 〃 | `bash deploy/firebase/setup.sh` |
| 4. 지금 데이터 내보내기 | **지금 운영 서버** (데이터를 옮길 때만) | `node tools/firebase/export-data.js ...` |
| 5. 데이터 올리기 | 설치하는 사람 | `gcloud storage cp / rsync` |
| 6. 배포 | 설치하는 사람 | `bash deploy/firebase/deploy.sh` |
| 7. 주소 연결 · 확인 | Firebase 콘솔 | 맞춤 도메인 |

## 1. 준비물

- Firebase 프로젝트 1개 (Blaze 요금제: Hosting → Cloud Run 연결에 필요)
- [Google Cloud SDK (gcloud)](https://cloud.google.com/sdk/docs/install) — `gcloud auth login`
- [Firebase CLI](https://firebase.google.com/docs/cli) — `npm i -g firebase-tools` 후 `firebase login`
- Node.js 22.13 이상은 **지금 운영 서버에서 데이터 내보낼 때만** 필요 (이미 PMPia 가 그 버전으로 돌고 있음)
- Docker 는 없어도 됨 (Cloud Build 가 클라우드에서 빌드)

> Google Cloud Shell(브라우저에서 여는 터미널)에는 gcloud · firebase · git 이 이미 있습니다. 거기서 이 저장소를 clone 하면 1절이 끝납니다.

## 2. 설정 파일

```bash
cp deploy/firebase/config.env.example deploy/firebase/config.env
```
채울 값:

| 이름 | 예 | 설명 |
|---|---|---|
| `PROJECT` | `my-pmpia` | Firebase 프로젝트 ID |
| `REGION` | `asia-northeast3` | 서울. 그대로 두면 됨 |
| `SERVICE` | `pmpia` | Cloud Run 서비스 이름 |
| `BUCKET` | (비움) | 비우면 `pmpia-data-<PROJECT>` |
| `PUBLIC_URL` | `https://pmpia.example.com` | **사용자가 접속할 주소.** 비밀번호 찾기 메일의 링크도 이 주소로 나감 |
| `MAX_FILE_MB` | `30` | 첨부 1개 최대. Cloud Run 요청 한도(32MiB) 때문에 30 이하 |
| `PROXY_HOPS` | `1` | 접속자 IP 위치. 7절에서 확인 후 필요하면 2 |

## 3. 처음 한 번 준비

```bash
bash deploy/firebase/setup.sh
```
API 켜기, 데이터 버킷, 서비스 계정 · 권한, 비밀값 2개(첫 관리자 비밀번호 · 초기화 비밀번호)를 만듭니다. 다시 돌려도 안전합니다.

## 4. 지금 데이터 내보내기 (기존 데이터를 옮길 때)

**빈 PMPia 로 새로 시작하면 4 · 5절은 건너뜁니다.** 첫 실행 때 admin 계정이 3절의 비밀번호로 만들어집니다.

지금 운영 서버(Windows)의 PMPia 폴더에서:
```powershell
# 실제 이전 날에는 먼저 PMPia 를 멈춤 (멈춘 뒤 들어온 입력이 빠지지 않게)
node tools\firebase\export-data.js --data .\data --out C:\work\pmpia-export --public-url https://pmpia.example.com --no-mail
```
- `--no-mail`: 사본에서 메일(SMTP) 설정을 비움 (서버 · 계정 · 앱 비밀번호 · 보내는 주소, 접속 주소만 남김). **정한 방식: 메일은 새 환경 관리자가 관리자 → 메일 설정에서 직접 넣음.** 넣기 전까지 로그인 화면의 '비밀번호 찾기'는 꺼져 있음.
- **사본 DB 는 비밀 자료입니다.** 계정 · 이메일 · 비밀번호 해시 · 업무 데이터가 그대로 들어 있습니다. 메신저 · 메일 첨부로 보내지 말고 버킷에 바로 올린 뒤 로컬 사본은 지우세요.
- 운영 폴더에 `tools\firebase\export-data.js` 가 없으면 이 저장소의 파일 하나만 복사해 와서 `--data` 로 운영 `data` 폴더를 가리키면 됩니다.
- Node 버전: 내보내기는 22.13 이상이면 됨 (2026-12-17 연습 때 운영 서버는 v26, 컨테이너는 22 — SQLite 파일 형식은 같음).
- 결과
  - `seed\pmpia.db` : 일관된 DB 사본. 로그인 세션 · 비밀번호 재설정 링크는 지움, 메일 링크 주소는 `--public-url` 로 바꿈 (원본은 그대로)
  - `inventory.json` : 사용자 · 레코드 · 첨부 건수와 용량, 메일 설정 여부(비밀번호 없음), `PMPIA_*` 환경변수. **옮긴 뒤 비교용으로 보관**
- 첨부 파일은 `data\files` 폴더 그대로 씁니다 (5절).

## 5. 데이터 올리기

```bash
BUCKET=pmpia-data-<PROJECT>
gcloud storage cp  <내보낸 폴더>/seed/pmpia.db  gs://$BUCKET/seed/pmpia.db
gcloud storage rsync <운영 data 폴더>/files     gs://$BUCKET/files --recursive
```
새 서버가 처음 켜질 때 DB 복제본이 없으면 `seed/pmpia.db` 로 시작하고, 그 뒤로는 복제본에서만 되살립니다. (seed 를 나중에 바꿔도 이미 돌고 있는 데이터를 덮지 않음)

## 6. 배포

```bash
bash deploy/firebase/deploy.sh
```
- 처음 설치와 **새 판 올리기 모두 이 명령 하나**입니다.
- 이미 돌고 있으면 서버를 0대로 내려 옛 서버가 DB 마지막 복제를 끝내게 한 뒤, 새 판을 1대로 올립니다. 1~2분 접속이 끊깁니다. (SQLite 는 서버 2대가 같이 쓰면 깨지므로 일부러 겹치지 않게 함)
- 끝에 `/api/config` 응답을 확인하고 Firebase Hosting 까지 배포합니다.

## 7. 주소 연결 · 확인

1. Firebase 콘솔 → Hosting → **맞춤 도메인 추가** → `PUBLIC_URL` 의 도메인. 안내하는 DNS 레코드를 도메인 DNS 에 넣음. (그전에는 `https://<PROJECT>.web.app` 으로 접속)
2. 로그인 → 관리자 **📜 이력 → 접속·계정 이력** 의 IP 가 내 실제 공인 IP 인지 확인. 다르면 `PROXY_HOPS=2` 로 바꾸고 6절 다시.
3. 4절 `inventory.json` 과 비교: 사용자 수, 프로젝트 · 레코드 건수, 첨부 개수.
4. 첨부 하나 올리고 내려받기, `MAX_FILE_MB` 넘는 파일은 거부되는지.
5. 관리자 → 메일 설정: 새 환경의 메일 서버 · 계정 · 앱 비밀번호 · 보내는 주소를 넣고(접속 주소는 `PUBLIC_URL` 인지 확인) **시험 메일** 보내기.
6. 다음 날 `gs://<버킷>/backups/` 에 `pmpia-날짜-시각.db` 가 생겼는지.
7. 카카오 회의록 도구를 쓰면 `tools/kakao/.env` 의 `PMPIA_URL` 을 새 주소로.

## 8. 되돌리기 · 복원

| 상황 | 방법 |
|---|---|
| 새 판이 이상함 | Cloud Run 콘솔 → 리비전 → 이전 리비전으로 트래픽 100% (DB 는 그대로) |
| 특정 시점 데이터로 | `litestream restore -o restored.db -timestamp 2026-12-20T09:00:00Z gs://<버킷>/litestream` → 확인 뒤 `seed` 로 올리고 복제본 폴더(`litestream/`)를 비운 뒤 6절 |
| 하루 백업으로 | `gs://<버킷>/backups/pmpia-날짜-시각.db` 를 위와 같이 |
| 이전 자체를 취소 | 옛 운영 서버의 PMPia 를 다시 켜고 DNS 를 옛 주소로. **옛 서버 data 폴더는 이전이 안정될 때까지 지우지 말 것** |

## 9. 지금 운영과 다른 점 (왜 이렇게 했나)

| 구분 | 지금 운영(Windows 한 대) | Firebase 판 | 이유 |
|---|---|---|---|
| npm 패키지 | 없음 | 없음 | Node 22 내장 기능만 씀 |
| DB | `data/pmpia.db` | 컨테이너 안 + Litestream 복제 | Cloud Run 디스크는 꺼지면 사라짐, 버킷 폴더는 파일 잠금이 안 돼 SQLite 를 못 둠 |
| 첨부 · 백업 | `data/files`, `data/backups` | 버킷 `/gcs/files`, `/gcs/backups` | `PMPIA_FILE_DIR`, `PMPIA_BACKUP_DIR` |
| 로그인 쿠키 | `pmpia_sid` | `__session` | Hosting 은 이 이름의 쿠키만 서버로 넘김 (`PMPIA_COOKIE_NAME`) |
| 접속자 IP | 같은 PC cloudflared 의 `CF-Connecting-IP` | `X-Forwarded-For` 오른쪽 N 번째 | `PMPIA_PROXY_HOPS` |
| 첨부 크기 | 50MB | 30MB | Cloud Run HTTP/1 요청 32MiB |
| 앱 안 예약 작업 (세션 · 가입 · 이력 정리, 하루 백업) | 늘 켜진 PC | 서버 1대 상시 + CPU 상시 할당 | 요청이 없을 때도 돌아야 함 |
| 상시 실행 · 재시작 | 예약 작업 + `start_cloudflare.bat` 루프 | Cloud Run | |
| 외부 공개 | cloudflared 터널 | Firebase Hosting | |
| 비밀값 | 환경변수 | Secret Manager | |
| 메일 | 직접 SMTP(587/465), 설정은 DB | 그대로 (Cloud Run 은 25번만 막음) | |
| Windows 전용 (`*.bat`, `tools/external.ps1`, NSSM) | 사용 | 컨테이너에 넣지 않음 | |

환경변수의 기본값은 지금 운영과 같으므로, 이 변경을 지금 운영 서버에 올려도 동작은 바뀌지 않습니다.

## 10. 시험한 것 (2026-12-17)

- `tests/api.js`: 248 통과 / 1 실패 — 실패 1개(SQLite 실험 기능 경고가 오류 로그로 잡힘)는 이 변경 전에도 똑같음
- `__session` 쿠키 로그인, HOPS=1 에서 이력 IP = `X-Forwarded-For` 맨 오른쪽, https 면 Secure 쿠키
- Docker + Litestream 0.5.9 (Cloud Storage 대신 로컬 폴더 복제본): seed 로 첫 시작 → 기록 → 컨테이너 버리고 새로 → 복제본에서 복원, 기록 유지
- `export-data.js --public-url`: 사본의 메일 링크 주소만 바뀌고 원본 DB 는 그대로, 사본으로 서버 정상 시작
- **시험 못 한 것:** 실제 Cloud Run · Cloud Storage · Firebase Hosting · `setup.sh` · `deploy.sh` (프로젝트가 없어 문법 검사만)
