#!/bin/sh
# docker_smoke.sh <image> [port]
# 起容器 → 探 HTTP → 验 venv 依赖 → 验 puppeteer → 验 healthcheck
# 任一失败 exit 1；无论成败都清理容器
set -u

IMAGE="${1:?用法: docker_smoke.sh <image> [port]}"
PORT="${2:-15757}"
NAME="drpy-smoke-$$"
FAIL=0

say() { printf '%s %s\n' "$1" "$2"; }
ok()   { say "[PASS]" "$1"; }
bad()  { say "[FAIL]" "$1"; FAIL=1; }

cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM

cleanup
docker run -d --name "$NAME" -p "127.0.0.1:${PORT}:5757" -e TZ=Asia/Shanghai "$IMAGE" >/dev/null \
  || { bad "容器启动失败"; exit 1; }

i=0
while [ $i -lt 60 ]; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/" 2>/dev/null || echo 000)
  [ "$code" = "200" ] && break
  i=$((i+1)); sleep 2
done
[ "${code:-000}" = "200" ] && ok "HTTP 200" || bad "HTTP 未就绪（最后一次 ${code:-000}）"

docker exec "$NAME" sh -c "grep -qx 'VIRTUAL_ENV=/app/.venv' /app/.env" >/dev/null 2>&1 \
  && ok ".env 指向 venv" || bad ".env 的 VIRTUAL_ENV 不是 /app/.venv"

docker exec "$NAME" /app/.venv/bin/python3 -c "import requests,lxml,pyquery; from Crypto.Cipher import AES" >/dev/null 2>&1 \
  && ok "venv 依赖完整" || bad "venv 缺少 requests/lxml/pyquery/pycryptodome"

docker exec "$NAME" sh -c "mkdir -p /app/.smoke && cat > /app/.smoke/p.mjs <<'EOF'
import puppeteer from 'puppeteer';
try {
  const b = await puppeteer.launch();
  const p = await b.newPage();
  await p.setContent('<h1>ok</h1>');
  const t = await p.\$eval('h1', e => e.textContent);
  await b.close();
  console.log('PUPPETEER_OK:' + t);
} catch (e) { console.log('PUPPETEER_ERR:' + e.message.split('\n')[0]); }
EOF
cd /app && node .smoke/p.mjs" 2>&1 | grep -q 'PUPPETEER_OK:ok' \
  && ok "puppeteer 可启动" || bad "puppeteer 启动失败（Could not find Chrome / sandbox）"

i=0
while [ $i -lt 45 ]; do
  h=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME" 2>/dev/null)
  case "$h" in healthy) break;; none) break;; unhealthy) break;; esac
  i=$((i+1)); sleep 2
done
case "${h:-none}" in
  healthy|none) ok "healthcheck=${h:-none}" ;;
  *) bad "healthcheck=${h}（看图/.State.Health.Log）" ;;
esac

[ "$FAIL" = "0" ] && echo "SMOKE: PASS ($IMAGE)" || echo "SMOKE: FAIL ($IMAGE)"
exit "$FAIL"
