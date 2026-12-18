# PMPia 서버 컨테이너 (Cloud Run · Firebase Hosting 뒤)
#  - Node 22 내장 SQLite(node:sqlite) 를 쓰므로 npm 패키지 설치 없음
#  - Litestream: DB(pmpia.db) 를 Cloud Storage 로 실시간 복제, 켜질 때 복원
#  자세한 순서: docs/firebase-이전.md
FROM node:22-bookworm-slim

ARG LITESTREAM_VERSION=0.5.9
ARG LITESTREAM_SHA256=e8612ef5424802723e8cfa2d07a182df60f9af71839b5ff5ef1e80dff38efbdd
ADD --checksum=sha256:${LITESTREAM_SHA256} \
    https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz /tmp/litestream.tgz
RUN tar -xzf /tmp/litestream.tgz -C /usr/local/bin litestream && rm /tmp/litestream.tgz \
 && apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.js ./
COPY public ./public
COPY deploy/firebase/litestream.yml /etc/litestream.yml
COPY deploy/firebase/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data && chown -R node:node /app /data

# 지금 운영(11번)과 같은 한국 시간 (백업 파일 이름 · 로그 시각)
ENV TZ=Asia/Seoul \
    NODE_ENV=production \
    PMPIA_HOST=0.0.0.0 \
    PMPIA_PORT=8080 \
    PMPIA_DATA_DIR=/data
USER node
EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]
