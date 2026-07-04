#!/usr/bin/env bash
# ── OPS-REBUILD v1 — rebuild render-service bằng ĐÚNG 1 LỆNH, tự lo hết các bẫy vận hành thật ──
#
#   ./hyperframes-service/scripts/rebuild.sh            # full: sync main → chờ Docker → build → hậu kiểm
#   ./hyperframes-service/scripts/rebuild.sh --no-pull  # dev/test nhánh: build HEAD hiện tại, không sync
#   ./hyperframes-service/scripts/rebuild.sh --offline  # ép đường vòng offline (BuildKit off) không hỏi
#
# Diệt 6 sự cố thật (3 ngày 30/06–02/07):
#   #1 quên git pull → build code CŨ tưởng mới        → bước 1 tự sync (ff-only, diverge thì DỪNG)
#   #2 DNS Docker chết sau Mac sleep                   → bước 3 tiền kiểm registry + chẩn đoán + offline
#   #3 Docker Desktop chưa dậy đã build                → bước 2 tự mở + poll (ping socket, KHÔNG treo)
#   #4 up không chỉ định service → kéo cả cloudflared  → bước 4 LUÔN chỉ định hf-render
#   #5 quên GIT_COMMIT → image hash "dev"              → bước 4 tự gắn hash HEAD
#   #6 không biết image mới đã chạy chưa               → bước 5 so build.commit trên /health
#
# Exit: 0 = thành công end-to-end · 1 = fail (đã in chẩn đoán). Không dependency ngoài bash/git/docker/curl.

set -u -o pipefail

# ── tự định vị: script nằm ở hyperframes-service/scripts/ → service dir = cha của scripts/ ──
SERVICE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SERVICE_DIR" || { echo "không cd được vào $SERVICE_DIR"; exit 1; }

G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; N=$'\033[0m'
say()  { echo "[rebuild] $*"; }
die()  { echo "${R}$*${N}"; exit 1; }

NO_PULL=0; OFFLINE=0
for a in "$@"; do
  case "$a" in
    --no-pull) NO_PULL=1 ;;
    --offline) OFFLINE=1 ;;
    *) die "cờ lạ: $a (chỉ có --no-pull, --offline)" ;;
  esac
done

# ── bước 1/5 — git sync (bẫy #1: build code cũ tưởng mới) ──────────────────────────────────────
say "bước 1/5 — git sync"
if [ "$NO_PULL" = "1" ]; then
  echo "${Y}⚠ --no-pull: build HEAD hiện tại ($(git rev-parse --short HEAD) trên nhánh $(git rev-parse --abbrev-ref HEAD)), không sync main.${N}"
else
  BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  [ "$BRANCH" = "main" ] || die "Đang trên nhánh '$BRANCH' (phải là main). Muốn build nhánh này: chạy lại với --no-pull."
  git fetch origin main --quiet || die "git fetch origin main lỗi — kiểm mạng/quyền repo."
  LOCAL="$(git rev-parse HEAD)"; REMOTE="$(git rev-parse origin/main)"; BASE="$(git merge-base HEAD origin/main)"
  if [ "$LOCAL" = "$REMOTE" ]; then
    say "main đã mới nhất ($(git rev-parse --short HEAD))"
  elif [ "$LOCAL" = "$BASE" ]; then
    say "local đứng SAU origin/main → git pull --ff-only"
    git pull --ff-only || die "pull --ff-only lỗi (working tree bẩn?). Stash/commit thay đổi local rồi chạy lại."
  elif [ "$REMOTE" = "$BASE" ]; then
    echo "${Y}⚠ local ĐI TRƯỚC origin/main (commit chưa push) — build HEAD hiện tại.${N}"
  else
    die "main local DIVERGE với origin/main.
Xử tay rồi chạy lại:  git status  →  git stash (nếu có đổi dở)  →  git pull --rebase origin main"
  fi
fi
HASH="$(git rev-parse --short HEAD)"

# ── bước 2/5 — chờ Docker sẵn sàng (bẫy #3) ────────────────────────────────────────────────────
# KHÔNG dùng `docker info` để poll — daemon lơ lửng làm nó TREO hàng phút. Ping socket bằng curl
# (--max-time 4) vào /_ping: nhanh, có timeout, trả "OK" khi daemon thật sự sẵn sàng.
docker_ping() {
  for sock in "$HOME/.docker/run/docker.sock" "/var/run/docker.sock"; do
    if [ -S "$sock" ] && curl -s --unix-socket "$sock" --max-time 4 http://localhost/_ping 2>/dev/null | grep -q "OK"; then
      return 0
    fi
  done
  return 1
}
say "bước 2/5 — chờ Docker sẵn sàng"
if ! docker_ping; then
  say "Docker chưa chạy → mở Docker Desktop, poll mỗi 5s (timeout 180s)…"
  open -a Docker 2>/dev/null || true
  WAITED=0
  until docker_ping; do
    sleep 5; WAITED=$((WAITED + 5))
    [ "$WAITED" -ge 180 ] && die "Docker không dậy sau 180s → mở Docker Desktop → Troubleshoot → Restart, rồi chạy lại script."
    say "  … đợi Docker (${WAITED}s/180s)"
  done
fi
say "Docker OK"

# ── bước 3/5 — tiền kiểm mạng registry (bẫy #2: DNS chết sau Mac sleep) ────────────────────────
say "bước 3/5 — tiền kiểm mạng registry"
BUILD_PREFIX=""
if [ "$OFFLINE" = "1" ]; then
  echo "${Y}⚠ --offline: bỏ kiểm mạng, build không BuildKit (dùng image nền local).${N}"
  BUILD_PREFIX="COMPOSE_BAKE=false DOCKER_BUILDKIT=0"
elif curl -sI --max-time 8 https://auth.docker.io/token >/dev/null 2>&1; then
  say "registry thông"
else
  echo "${R}Không với tới auth.docker.io (DNS/mạng trong Docker hay chết sau khi Mac sleep). Chẩn đoán:${N}"
  echo "  1) Restart Docker Desktop (menu cá voi → Restart) — thường hết ngay."
  echo "  2) Kiểm Wi-Fi/VPN (VPN công ty hay chặn registry)."
  echo "  3) Docker Desktop → Settings → Docker Engine → thêm: \"dns\": [\"8.8.8.8\",\"1.1.1.1\"] → Apply & Restart."
  if docker image inspect node:22-bookworm-slim >/dev/null 2>&1; then
    echo "Image nền node:22-bookworm-slim ĐÃ có local → có thể build OFFLINE (BuildKit off, không kéo metadata)."
    printf "Đi đường vòng offline luôn? [y/N] "
    read -r ANS
    case "$ANS" in
      y|Y) BUILD_PREFIX="COMPOSE_BAKE=false DOCKER_BUILDKIT=0" ;;
      *) die "Dừng. Sửa mạng theo 3 gợi ý trên rồi chạy lại (hoặc chạy với --offline)." ;;
    esac
  else
    die "Image nền chưa có local → bắt buộc phải có mạng registry. Sửa mạng theo 3 gợi ý trên rồi chạy lại."
  fi
fi

# ── bước 4/5 — build + up CHỈ hf-render (bẫy #4 cloudflared, #5 GIT_COMMIT) ────────────────────
say "bước 4/5 — build + up hf-render (GIT_COMMIT=$HASH)"
# LUÔN chỉ định service hf-render: compose còn service cloudflared đang STOP CHỦ Ý (token rỗng,
# tunnel thật là ngrok) — up không chỉ định sẽ cố kéo cloudflare/cloudflared:latest.
if ! env $BUILD_PREFIX GIT_COMMIT="$HASH" docker compose up -d --build hf-render; then
  die "docker compose build/up lỗi — xem log phía trên. Thường gặp: mạng registry (chạy lại chọn offline) hoặc syntax Dockerfile."
fi

# ── bước 5/5 — hậu kiểm: image MỚI thật sự đang chạy? (bẫy #6 cache cũ đội lốt) ────────────────
say "bước 5/5 — hậu kiểm /health (poll tối đa 60s)"
HEALTH=""
WAITED=0
while [ "$WAITED" -lt 60 ]; do
  HEALTH="$(curl -s --max-time 4 http://localhost:8080/health 2>/dev/null || true)"
  RUNNING="$(printf '%s' "$HEALTH" | grep -o '"commit":"[^"]*"' | head -1 | cut -d'"' -f4)"
  if [ -n "${RUNNING:-}" ]; then
    if [ "$RUNNING" = "$HASH" ]; then
      BUILT_AT="$(printf '%s' "$HEALTH" | grep -o '"builtAt":"[^"]*"' | head -1 | cut -d'"' -f4)"
      QC="$(printf '%s' "$HEALTH" | grep -o '"qcGate":"[^"]*"' | head -1 | cut -d'"' -f4)"
      echo "${G}✅ IMAGE MỚI ĐANG CHẠY: $RUNNING (built ${BUILT_AT:-?}) · QC_GATE=${QC:-?}${N}"
      exit 0
    fi
    # health trả lời nhưng hash LỆCH → container cũ còn chạy / build không ăn → đỏ ngay, khỏi đợi hết 60s.
    echo "${R}❌ HASH LỆCH: container đang chạy build.commit='$RUNNING', vừa build '$HASH'.${N}"
    echo "Chẩn đoán:"
    echo "  docker ps"
    echo "  docker logs hf-render --tail 20"
    echo "  docker compose ps"
    exit 1
  fi
  sleep 5; WAITED=$((WAITED + 5))
  say "  … đợi /health (${WAITED}s/60s)"
done
echo "${R}❌ /health không trả lời sau 60s.${N}"
echo "Chẩn đoán:"
echo "  docker ps"
echo "  docker logs hf-render --tail 20"
echo "  docker compose ps"
exit 1
